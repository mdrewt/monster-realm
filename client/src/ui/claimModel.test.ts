// ui/claimModel.test.ts — AUTH-48/52/54/55/56/59.
//
// EARS COVERED
//   AUTH-54 — the FOUR-WAY reject taxonomy, keyed on the EXACT strings
//             `complete_guest_claim` returns (server-module/src/accounts.rs: its guard
//             chain, `ERR_INVALID_CODE` and `REJECT_ALREADY_DELETED`). Read from the Rust
//             source, not transcribed from the spec prose.
//   AUTH-55 — client-side elapsed time is NEVER grounds to resume automatic `join_game`
//             while a claim code is outstanding and not explicitly declined.
//   AUTH-56 — declining a pending claim requires a DISTINCT confirmation step naming the
//             irreversible consequence before the code is deleted and joining is permitted.
//   AUTH-48 — a code-exchange failure on a tab with no prior session routes HERE, with
//             distinct copy, and NEVER through the session model.
//   AUTH-52 — the join veto's UI-visible half: while a live unconsumed code exists, a join
//             action does not join.
//   AUTH-59 — a join / retry-join / decline action attempted with no live connection
//             surfaces the ordinary disconnected feedback rather than being dropped.
//   ADR-0182 D16 — the first-run multi-device nudge is shown ONCE PER TAB on the first
//             claim-UI open (task-checklist item; ADR-0179 D8 item 6 deliberately gives it
//             no EARS criterion, so the pin is the ADR's own quoted copy).
//
// AUTH-48's NEGATIVE half ("SHALL NOT surface the session-expired state") is asserted in
// sessionModel.test.ts, where it is mechanical: that model's event vocabulary cannot
// express `sign-in-failed` at all. This file carries the positive half.
//
// PURE MODEL — no DOM, no SDK, no storage, NO CLOCK (that last one is AUTH-55, and it is
// enforced twice: once on the event vocabulary, once by scanning the module's own source).
// The storage half lives in `net/claimCode.ts` (claimCode.test.ts); this model receives the
// nudge flag as a BOOLEAN INPUT rather than reading it, so it stays pure.
//
// NO `new RegExp(...)` anywhere (Semgrep `detect-non-literal-regexp`, banned repo-wide).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildClaimViewModel,
  buildSignInGateView,
  CLAIM_EVENT_KINDS,
  CLAIM_INITIAL,
  CLAIM_REJECT_OUTCOMES,
  type ClaimEvent,
  type ClaimModelState,
  type ClaimPhase,
  type ClaimRejectOutcome,
  type ClaimViewModel,
  claimRejectDeletesCode,
  claimStep,
  classifyClaimReject,
  OWNERSHIP_STORE_URL,
  REJECT_TABLE,
  SIGN_IN_GATE_INITIAL,
  type SignInGateEvent,
  type SignInGatePhase,
  type SignInGateState,
  type SignInOffer,
  senseInvalidCode,
  shellSignInOffer,
  signInGateStep,
  signInOffer,
} from './claimModel';
import { CATALOG_EN } from './i18n/catalog.en';
import { CATALOG_FR } from './i18n/catalog.fr';
import { setLocale } from './i18n/resolver';

// ---------------------------------------------------------------------------
// i18n fixtures (slice 21r-b2). The claim copy lives in the typed catalog, so every expectation
// below is read from CATALOG_EN / CATALOG_FR by a hand-written key.
// ---------------------------------------------------------------------------

const EN_CATALOG = CATALOG_EN as unknown as Readonly<Record<string, unknown>>;
const FR_CATALOG = CATALOG_FR as unknown as Readonly<Record<string, unknown>>;

/** `catalog[key]`, which MUST be an own plain string. Client specs are not typechecked, so a
 *  mistyped key would otherwise read `undefined` and make every assertion against it vacuous —
 *  this throws instead, naming the locale and the key. */
function catalogString(
  catalog: Readonly<Record<string, unknown>>,
  locale: string,
  key: string,
): string {
  const value = Object.hasOwn(catalog, key) ? catalog[key] : undefined;
  if (typeof value !== 'string') {
    throw new Error(
      `catalog.${locale} has no plain-string entry for '${key}' (got ${typeof value})`,
    );
  }
  return value;
}

/** `catalog[key]`, which MUST be an own parameterised entry (a function); throws otherwise. */
function catalogFunction(
  catalog: Readonly<Record<string, unknown>>,
  locale: string,
  key: string,
): (params: { readonly provider: string }) => string {
  const value = Object.hasOwn(catalog, key) ? catalog[key] : undefined;
  if (typeof value !== 'function') {
    throw new Error(
      `catalog.${locale} has no parameterised entry for '${key}' (got ${typeof value})`,
    );
  }
  return value as (params: { readonly provider: string }) => string;
}

/** The repo-wide disconnected line (AUTH-59), read from the en catalog. */
const DISCONNECTED_FEEDBACK_EN = catalogString(EN_CATALOG, 'en', 'chrome.feedback.disconnected');

/** The sign-in offers a build can make. The cases below that assert Sign In, or the pending /
 *  prompt copy a build with a provider shows, are handed PROVIDER_OFFER. */
const PROVIDER_NAME = 'Acme ID';
const PROVIDER_OFFER: SignInOffer = { kind: 'provider', name: PROVIDER_NAME };
const NO_OFFER: SignInOffer = { kind: 'none' };

// ---------------------------------------------------------------------------
// The TWELVE exact reject strings `complete_guest_claim` can return, transcribed
// from server-module/src/accounts.rs by reading it, with the constant or guard each comes from.
// The guard NUMBERS are `complete_guest_claim`'s own `// Guard N` comments; the STRINGS are
// the Rust source.
// ---------------------------------------------------------------------------

/** accounts.rs `ERR_INVALID_CODE` — shared by guards 5 and 6 so malformed / never-existed /
 *  already-consumed are deliberately indistinguishable to a caller (AUTH-35's no-oracle
 *  requirement). */
const ERR_INVALID_CODE = 'invalid or already-used code';

/** accounts.rs `REJECT_ALREADY_DELETED` — guard 3's terminal branch: the signed-in account
 *  holds a permanent-deletion marker, checked before the pending-deletion branch. */
const ALREADY_DELETED = 'this account has already been permanently deleted';

/** The refusal of a claim whose guest holds its starter marker and owns no monster (a guest
 *  another account already claimed): the claim would move no monster. */
const GUEST_HAS_NO_MONSTER = 'guest has no monster to claim';

const SERVER_REJECTS: readonly (readonly [string, ClaimRejectOutcome, string])[] = [
  // reason string                      expected outcome                 provenance
  [ERR_INVALID_CODE, 'delete-code-and-permit-join', 'ERR_INVALID_CODE (guards 5/6)'],
  ['code expired', 'delete-code-and-permit-join', 'complete_guest_claim guard 7'],
  ['already has game data', 'retain-destination-terminal', 'complete_guest_claim guard 11'],
  ['account already claimed', 'retain-destination-terminal', 'complete_guest_claim guard 4'],
  ['cannot claim your own session', 'retain-destination-terminal', 'complete_guest_claim guard 8'],
  [
    'close your other tab, then retry',
    'retain-transient-no-autoretry',
    'complete_guest_claim guard 9',
  ],
  [
    'already in an ongoing battle',
    'retain-transient-no-autoretry',
    'complete_guest_claim guard 10',
  ],
  ['sign in required', 'retain-not-claim-specific', 'complete_guest_claim guard 1'],
  ['no account', 'retain-not-claim-specific', 'complete_guest_claim guard 2'],
  [ALREADY_DELETED, 'retain-not-claim-specific', 'REJECT_ALREADY_DELETED (guard 3, terminal)'],
  ['account pending deletion', 'retain-not-claim-specific', 'complete_guest_claim guard 3'],
  [GUEST_HAS_NO_MONSTER, 'delete-code-and-permit-join', 'complete_guest_claim guard 12'],
];

const GUEST_IDENTITY = 'guest-identity-hex';

function stateOf(overrides: Partial<ClaimModelState> = {}): ClaimModelState {
  return { ...CLAIM_INITIAL, ...overrides };
}

/** A state with a live, unconsumed claim code — the F2 join-veto situation. */
function pending(overrides: Partial<ClaimModelState> = {}): ClaimModelState {
  return stateOf({ phase: 'code-pending', codeRetained: true, joinPermitted: false, ...overrides });
}

const EVENTS: readonly ClaimEvent[] = [
  { kind: 'claim-ui-opened', nudgeAlreadySeen: false },
  { kind: 'claim-ui-opened', nudgeAlreadySeen: true },
  { kind: 'claim-pending', code: 'a'.repeat(64) },
  { kind: 'claim-awaiting-account' },
  { kind: 'claim-rejected', message: ERR_INVALID_CODE, claimedFrom: undefined },
  { kind: 'claim-rejected', message: ERR_INVALID_CODE, claimedFrom: GUEST_IDENTITY },
  { kind: 'claim-rejected', message: 'already has game data', claimedFrom: undefined },
  { kind: 'claim-rejected', message: 'close your other tab, then retry', claimedFrom: undefined },
  { kind: 'claim-rejected', message: 'sign in required', claimedFrom: undefined },
  { kind: 'claim-succeeded' },
  { kind: 'sign-in-failed', reason: 'sign-in-rejected' },
  { kind: 'decline-requested' },
  { kind: 'decline-confirmed', hasLiveConnection: true },
  { kind: 'decline-confirmed', hasLiveConnection: false },
  { kind: 'decline-cancelled' },
  { kind: 'join-requested', hasLiveConnection: true },
  { kind: 'join-requested', hasLiveConnection: false },
  { kind: 'retry-join-requested', hasLiveConnection: true },
  { kind: 'retry-join-requested', hasLiveConnection: false },
];

const SWEEP_STATES: readonly ClaimModelState[] = [
  CLAIM_INITIAL,
  pending(),
  pending({ confirmPending: true }),
  stateOf({ phase: 'awaiting-account', codeRetained: true }),
  stateOf({ phase: 'rejected', outcome: 'retain-destination-terminal', codeRetained: true }),
  stateOf({ phase: 'rejected', outcome: 'retain-transient-no-autoretry', codeRetained: true }),
  stateOf({ phase: 'rejected', outcome: 'retain-not-claim-specific', codeRetained: true }),
  stateOf({ phase: 'rejected', outcome: 'delete-code-and-permit-join', joinPermitted: true }),
  stateOf({ phase: 'sign-in-failed', signInReason: 'sign-in-rejected' }),
  stateOf({ phase: 'claimed', joinPermitted: true }),
];

// ===========================================================================
// AUTH-54 — the four-way taxonomy, driven by the EXACT server strings.
// ===========================================================================

describe('classifyClaimReject (AUTH-54): the four-way taxonomy over the exact accounts.rs strings', () => {
  it('★★ BITES: all twelve server reject strings classify into their AUTH-54 bucket', () => {
    // Each bucket has a distinct consequence, and getting one wrong is destructive in a
    // different way:
    //   delete-code-and-permit-join   — the code is DEAD (consumed / never existed /
    //       expired). Retaining it vetoes `join_game` on this tab FOREVER: the player can
    //       never re-enter the world.
    //   retain-destination-terminal   — the CODE is fine, the ACCOUNT cannot take it
    //       ('already has game data' is F2's namesake). Deleting the code here throws away
    //       a live claim that a DIFFERENT account could still complete.
    //   retain-transient-no-autoretry — the code and the account are both fine; a
    //       precondition is momentarily false. Deleting is data loss; auto-retrying is
    //       AUTH-55's forbidden timer.
    //   retain-not-claim-specific     — nothing about the CLAIM failed; the caller was not
    //       in a position to claim at all. Presenting it as a claim error tells the player
    //       their guest progress is gone when it is not.
    let checked = 0;
    for (const [message, expected, provenance] of SERVER_REJECTS) {
      expect(classifyClaimReject(message), `${JSON.stringify(message)} — ${provenance}`).toBe(
        expected,
      );
      checked += 1;
    }
    expect(checked, 'the twelve accounts.rs reject strings must all be exercised').toBe(12);
  });

  it('★★ BITES: the already-deleted refusal is classified by its own table row [RB151-C1.1-ALREADY-DELETED-ROW]', () => {
    // WRONG IMPL KILLED: the string left to the unknown-message default. The bucket matches
    // today, but a future change of the default bucket would silently move a known server
    // refusal with it.
    expect(REJECT_TABLE.has(ALREADY_DELETED), 'an explicit row, not the default').toBe(true);
    expect(REJECT_TABLE.get(ALREADY_DELETED)).toBe('retain-not-claim-specific');
    expect(classifyClaimReject(ALREADY_DELETED)).toBe('retain-not-claim-specific');
    const step = claimStep(pending(), {
      kind: 'claim-rejected',
      message: ALREADY_DELETED,
      claimedFrom: undefined,
    });
    expect(step.effect).toBe('none');
    expect(step.next.codeRetained).toBe(true);
    expect(step.next.joinPermitted).toBe(false);
    expect(step.next.phase).toBe('rejected');
  });

  it('★★ BITES: every server reject string has its own row, and the table has no other [RB151-C1.3-EVERY-SERVER-STRING-HAS-A-ROW]', () => {
    // No known server refusal relies on the default bucket; no row names a string the server
    // never sends.
    for (const [message, expected, provenance] of SERVER_REJECTS) {
      expect(REJECT_TABLE.get(message), `${JSON.stringify(message)} — ${provenance}`).toBe(
        expected,
      );
    }
    expect(SERVER_REJECTS.length).toBe(12);
    expect(REJECT_TABLE.size).toBe(SERVER_REJECTS.length);
  });

  it('★★ BITES: a guest with no monster left to claim deletes the code and lets the player join', () => {
    // WRONG IMPL KILLED: the refusal left to the unknown-message bucket, which retains a code
    // that completes no claim while the guest owns no monster, and vetoes join_game on this
    // tab until the player declines it.
    const step = claimStep(pending(), {
      kind: 'claim-rejected',
      message: GUEST_HAS_NO_MONSTER,
      claimedFrom: undefined,
    });
    expect(step.next.phase).toBe('rejected');
    expect(step.next.outcome).toBe('delete-code-and-permit-join');
    expect(step.next.codeRetained).toBe(false);
    expect(step.next.joinPermitted).toBe(true);
    expect(step.effect).toBe('delete-code-and-permit-join');
  });

  it('★★ BITES: matching is EXACT — a near-miss is never classified as the string it resembles', () => {
    // connection.ts:596-602 states the house rule and the reason: "the SDK delivers the
    // reducer's Err string VERBATIM (SenderError(errorString)) ... a substring test would
    // swallow hypothetical non-benign messages that merely contain the phrase".
    //
    // WRONG IMPL KILLED (a): `message.includes('code expired')`. `'the code expired
    //   yesterday'` — or any future wrapped/prefixed SDK error — would then DELETE the
    //   player's live claim code.
    // WRONG IMPL KILLED (b): a case-folding or trimming match. The server literal is
    //   lowercase and untrimmed; anything else is a second, divergent copy of the contract.
    // WRONG IMPL KILLED (c): `startsWith`. `'no account'` is a prefix of nothing today, but
    //   `'already has game data'` and `'already in an ongoing battle'` share a 7-character
    //   head and sit in DIFFERENT buckets — a prefix or `includes('already')` classifier
    //   silently merges a terminal failure with a retriable one.
    const nearMisses: readonly string[] = [
      'Code expired',
      'CODE EXPIRED',
      ' code expired',
      'code expired ',
      'the code expired yesterday',
      'error: invalid or already-used code',
      'invalid or already-used code.',
      'already',
      'already has game',
      'account',
      '',
    ];
    for (const message of nearMisses) {
      expect(
        classifyClaimReject(message),
        `${JSON.stringify(message)} is NOT a server reject string — it must fall to the ` +
          'non-destructive bucket, never to delete-code-and-permit-join',
      ).toBe('retain-not-claim-specific');
    }
  });

  it('★★ BITES: an UNRECOGNISED message falls to the non-destructive bucket (fail-safe direction)', () => {
    // AUTH-54's last clause: "take no destructive action, and SHALL NOT present the failure
    // as claim-specific". An unknown message is exactly that situation — a network-shaped
    // SDK error, a future server reason, a wrapped rejection. Defaulting to
    // delete-code-and-permit-join would destroy a live claim on any error the client has
    // never seen before.
    fc.assert(
      fc.property(fc.string(), (message) => {
        const known = SERVER_REJECTS.some(([m]) => m === message);
        if (known) return;
        expect(classifyClaimReject(message)).toBe('retain-not-claim-specific');
      }),
    );
  });

  it('★★ BITES: deletesCode is TRUE for exactly one outcome (exhaustive over the taxonomy)', () => {
    // The taxonomy only matters through these two consequences, and they must move
    // together: a bucket that deletes the code without permitting join leaves the tab
    // vetoed with no code to complete; one that permits join while retaining the code
    // re-opens F2 (an account-class connection joining while a claim is outstanding).
    let deleting = 0;
    for (const outcome of CLAIM_REJECT_OUTCOMES) {
      const deletes = claimRejectDeletesCode(outcome);
      if (outcome === 'delete-code-and-permit-join') {
        expect(deletes, 'the one destructive bucket must actually delete').toBe(true);
        deleting += 1;
      } else {
        expect(deletes, `${outcome} must RETAIN the code — its name says so`).toBe(false);
      }
    }
    expect(deleting, 'exactly one bucket deletes').toBe(1);
    expect([...CLAIM_REJECT_OUTCOMES].sort()).toEqual(
      [
        'delete-code-and-permit-join',
        'retain-destination-terminal',
        'retain-not-claim-specific',
        'retain-transient-no-autoretry',
      ].sort(),
    );
  });

  it('★★ BITES: a rejected claim moves the model into the matching outcome, and only the delete bucket lifts the veto', () => {
    for (const [message, expected] of SERVER_REJECTS) {
      const step = claimStep(pending(), {
        kind: 'claim-rejected',
        message,
        claimedFrom: undefined,
      });
      expect(step.next.outcome, message).toBe(expected);
      // joinPermitted moves in LOCKSTEP with code deletion.
      expect(step.next.joinPermitted, `${message}: joinPermitted`).toBe(
        claimRejectDeletesCode(expected),
      );
      expect(step.next.codeRetained, `${message}: codeRetained`).toBe(
        !claimRejectDeletesCode(expected),
      );
      expect(step.effect, `${message}: effect`).toBe(
        claimRejectDeletesCode(expected) ? 'delete-code-and-permit-join' : 'none',
      );
    }
  });

  it('★★ BITES: NO reject path ever re-issues the claim (AUTH-54 "SHALL NOT auto-retry")', () => {
    // The parenthetical AUTH-54 gained at finalization is precise: "SHALL NOT auto-retry"
    // means SHALL NOT retry ON A CLIENT-SIDE TIMER (AUTH-55) — it does not conflict with
    // AUTH-53's reconnect-triggered reissue, which fires once per NEW CONNECTION and lives
    // in connection.ts's `.onApplied`, not here. So the mechanical form is: this model's
    // effect alphabet contains nothing that re-issues a claim.
    const allowed = ['none', 'join', 'delete-code-and-permit-join'];
    const seen = new Set<string>();
    for (const state of SWEEP_STATES) {
      for (const event of EVENTS) seen.add(claimStep(state, event).effect);
    }
    for (const effect of seen) {
      expect(allowed, `effect ${effect} is outside the sanctioned alphabet`).toContain(effect);
      expect(effect.indexOf('retry'), `effect ${effect} names a retry`).toBe(-1);
      expect(effect.indexOf('claim-again')).toBe(-1);
    }
    expect(seen.size, 'anti-vacuity: the sweep must observe more than one effect').toBeGreaterThan(
      1,
    );
  });
});

// ===========================================================================
// ERR_INVALID_CODE — disambiguated ONLY by ownAccount.claimedFrom.
// ===========================================================================

describe('senseInvalidCode (ADR-0182 D16): the ONE client-side disambiguation of ERR_INVALID_CODE', () => {
  it('★★ BITES: a set `claimedFrom` means OUR claim already succeeded; absent means the code is unusable', () => {
    // Guards 5 and 6 return the SAME string on purpose (AUTH-35: no code-existence oracle),
    // so the client cannot tell "never existed" from "already consumed" — and MUST NOT try.
    // The single legitimate disambiguation is local and non-oracular: if OUR OWN account row
    // now carries `claimed_from`, the code was consumed BY US (the pre-drop promise did
    // settle server-side) and the claim SUCCEEDED. Anything else is a dead code.
    expect(senseInvalidCode(GUEST_IDENTITY)).toBe('claim-already-succeeded');
    expect(senseInvalidCode(undefined)).toBe('code-unusable');
    expect(senseInvalidCode(''), 'an empty identity is not a claim').toBe('code-unusable');
  });

  it('★★ BITES: the disambiguation takes exactly ONE input — no elapsed time, no attempt count', () => {
    // AUTH-55 in miniature. A signature that also took `nowMs` or `attempts` would let
    // "we have been trying for a while, assume it worked" creep in — a client-side
    // inference about server state, which is the exact class of bug the no-oracle rule and
    // ADR-0085 D3 both exist to prevent.
    expect(senseInvalidCode.length).toBe(1);
  });

  it('★★ BITES: ERR_INVALID_CODE WITH claimedFrom lands on `claimed`, not `rejected`', () => {
    // The reconnect-reissue race, end to end: connection.ts re-issues `complete_guest_claim`
    // on the new connection's first `onApplied` (AUTH-53). If the pre-drop call had already
    // succeeded, the reissue returns ERR_INVALID_CODE — and telling the player "invalid
    // code" at the exact moment their claim COMPLETED is the worst possible outcome: they
    // would decline, delete the code, and believe their guest progress was lost.
    const step = claimStep(pending(), {
      kind: 'claim-rejected',
      message: ERR_INVALID_CODE,
      claimedFrom: GUEST_IDENTITY,
    });
    expect(step.next.phase).toBe('claimed');
    expect(step.next.joinPermitted, 'a completed claim lifts the veto').toBe(true);
    expect(step.next.codeRetained, 'and the consumed code is gone').toBe(false);
  });

  it('★★ BITES: ERR_INVALID_CODE WITHOUT claimedFrom lands on the delete bucket (the ordinary dead-code path)', () => {
    const step = claimStep(pending(), {
      kind: 'claim-rejected',
      message: ERR_INVALID_CODE,
      claimedFrom: undefined,
    });
    expect(step.next.phase).toBe('rejected');
    expect(step.next.outcome).toBe('delete-code-and-permit-join');
    expect(step.next.joinPermitted).toBe(true);
  });

  it('★★ BITES: claimedFrom does NOT rewrite any OTHER reject (the disambiguation is scoped to ERR_INVALID_CODE)', () => {
    // WRONG IMPL KILLED: `if (claimedFrom !== undefined) return 'claimed'` applied to every
    // reject. 'account already claimed' (guard 4) fires PRECISELY BECAUSE `claimed_from` is
    // already set — from a DIFFERENT, earlier claim. Treating it as success would tell the
    // player this claim worked when their guest progress is still stranded.
    for (const [message, expected] of SERVER_REJECTS) {
      if (message === ERR_INVALID_CODE) continue;
      const step = claimStep(pending(), {
        kind: 'claim-rejected',
        message,
        claimedFrom: GUEST_IDENTITY,
      });
      expect(step.next.phase, `${message} must not be re-read as success`).toBe('rejected');
      expect(step.next.outcome, message).toBe(expected);
    }
  });
});

// ===========================================================================
// AUTH-55 — no elapsed-time resumption, enforced twice.
// ===========================================================================

describe('claimModel AUTH-55: no elapsed-time input can unblock joining', () => {
  it('★★ BITES: the event vocabulary carries NO time input', () => {
    // The mutant: "if the claim has been pending for 60 s, assume it failed and let the
    // player in". That silently re-opens F2 — an account-class connection joins while the
    // guest's claim code is still live, and the guest's progress is stranded behind a claim
    // that can now never complete.
    for (const kind of CLAIM_EVENT_KINDS) {
      for (const timeWord of [
        'tick',
        'timeout',
        'timer',
        'elapsed',
        'now',
        'expire-after',
        'auto',
      ]) {
        expect(String(kind).indexOf(timeWord), `event kind ${kind} names "${timeWord}"`).toBe(-1);
      }
    }
    expect(claimStep.length, 'claimStep takes exactly (state, event) — no clock argument').toBe(2);
  });

  it('★★ BITES (exhaustive): joinPermitted goes false -> true ONLY via a delete-bucket reject, a completed claim, or a CONFIRMED decline', () => {
    // The veto's whole safety argument, quantified. Any other transition into
    // `joinPermitted: true` is a way for `join_game` to resume while a live claim code is
    // outstanding — AUTH-52's exact prohibition, and the one AUTH-55 says elapsed time may
    // never cause.
    let lifted = 0;
    for (const state of SWEEP_STATES) {
      if (state.joinPermitted) continue;
      for (const event of EVENTS) {
        const step = claimStep(state, event);
        if (!step.next.joinPermitted) continue;
        lifted += 1;
        const via = event.kind;
        const legitimate =
          (via === 'claim-rejected' &&
            (classifyClaimReject((event as { message: string }).message) ===
              'delete-code-and-permit-join' ||
              (event as { claimedFrom?: string }).claimedFrom !== undefined)) ||
          via === 'claim-succeeded' ||
          (via === 'decline-confirmed' &&
            state.confirmPending &&
            (event as { hasLiveConnection: boolean }).hasLiveConnection);
        expect(legitimate, `the veto was lifted by ${via} from ${JSON.stringify(state)}`).toBe(
          true,
        );
      }
    }
    expect(
      lifted,
      'anti-vacuity: the sweep must observe the veto lifting at least once',
    ).toBeGreaterThan(0);
  });

  it('★ BITES: repeating the SAME event never drifts the state (no hidden counter that eventually unblocks)', () => {
    // A counter-based "give up after N attempts" is elapsed time by another name. Applying
    // one event twenty times must be indistinguishable from applying it once.
    const event: ClaimEvent = { kind: 'join-requested', hasLiveConnection: true };
    let state = pending();
    const first = claimStep(state, event).next;
    for (let i = 0; i < 20; i += 1) state = claimStep(state, event).next;
    expect(state).toEqual(first);
    expect(state.joinPermitted, 'a vetoed join must stay vetoed however often it is clicked').toBe(
      false,
    );
  });
});

// ===========================================================================
// AUTH-52 / AUTH-59 — the veto's UI half and the disconnected feedback.
// ===========================================================================

describe('claimModel AUTH-52 / AUTH-59: joining while vetoed, and acting with no live connection', () => {
  it('★★ BITES: a join action while a live code is outstanding does NOT join — and is not silent', () => {
    // AUTH-52's UI-visible half. The AUTHORITATIVE veto lives in connection.ts's
    // `.onApplied` (G18) and does not depend on this model — but a button that appears to
    // do nothing teaches the player the client is broken.
    for (const kind of ['join-requested', 'retry-join-requested'] as const) {
      const step = claimStep(pending(), { kind, hasLiveConnection: true });
      expect(step.effect, `${kind} must not join while the claim is outstanding`).toBe('none');
      expect(step.next.feedback, `${kind} must explain itself`).toBeDefined();
      expect(
        step.next.feedback,
        'a vetoed join is NOT a disconnection — the two causes must not share one line',
      ).not.toBe(DISCONNECTED_FEEDBACK_EN);
    }
  });

  it('★★ BITES: once the veto lifts, a join action actually joins', () => {
    // Anti-vacuity for the test above: `effect: 'none'` everywhere would satisfy it.
    for (const kind of ['join-requested', 'retry-join-requested'] as const) {
      const step = claimStep(stateOf({ phase: 'claimed', joinPermitted: true }), {
        kind,
        hasLiveConnection: true,
      });
      expect(step.effect, kind).toBe('join');
    }
  });

  it('★★ BITES (AUTH-59): the feedback line is EXACTLY the repo-wide disconnected string', () => {
    // "the SAME visible feedback as an ordinary disconnected action": the model's line is the
    // catalog's `chrome.feedback.disconnected` entry. Its English bytes are pinned by
    // catalog.test.ts CAT-01 (c) through `EXPECTED_PLAIN['chrome.feedback.disconnected']`.
    // WRONG IMPL KILLED: a claim-local copy of the line that drifts from the shared entry.
    const step = claimStep(stateOf({ phase: 'claimed', joinPermitted: true }), {
      kind: 'join-requested',
      hasLiveConnection: false,
    });
    expect(step.next.feedback).toBe(DISCONNECTED_FEEDBACK_EN);
  });

  it('★★ BITES (AUTH-59): all THREE actions produce that same line with no live connection, and none of them acts', () => {
    const feedbacks = new Set<string | undefined>();
    const cases: readonly (readonly [string, ClaimModelState, ClaimEvent])[] = [
      [
        'join',
        stateOf({ phase: 'claimed', joinPermitted: true }),
        { kind: 'join-requested', hasLiveConnection: false },
      ],
      [
        'retry-join',
        stateOf({ phase: 'claimed', joinPermitted: true }),
        { kind: 'retry-join-requested', hasLiveConnection: false },
      ],
      [
        'decline',
        pending({ confirmPending: true }),
        { kind: 'decline-confirmed', hasLiveConnection: false },
      ],
    ];
    for (const [label, state, event] of cases) {
      const step = claimStep(state, event);
      expect(step.effect, `${label} must not act with no live connection`).toBe('none');
      expect(step.next.feedback, `${label} must not be silently discarded`).toBeDefined();
      feedbacks.add(step.next.feedback);
    }
    expect([...feedbacks], 'one shared line, not one per handler').toEqual([
      DISCONNECTED_FEEDBACK_EN,
    ]);
  });

  it('★★ BITES: a dropped decline does NOT delete the code and leaves the confirmation armed', () => {
    // The worst possible way to mishandle AUTH-59 here: treat the dropped action as
    // completed, delete the code, and permit joining. The player's guest progress would be
    // unrecoverable and nothing would have been sent to the server.
    const step = claimStep(pending({ confirmPending: true }), {
      kind: 'decline-confirmed',
      hasLiveConnection: false,
    });
    expect(step.next.codeRetained, 'a dropped decline must not delete the code').toBe(true);
    expect(step.next.joinPermitted).toBe(false);
    expect(step.next.confirmPending, 'the confirmation is not spent by an undelivered click').toBe(
      true,
    );
  });
});

// ===========================================================================
// AUTH-56 — the decline confirmation.
// ===========================================================================

describe('claimModel AUTH-56: declining requires a DISTINCT second step naming the irreversible consequence', () => {
  it('★★ BITES: `decline-requested` arms the confirmation and deletes NOTHING', () => {
    // WRONG IMPL KILLED: a one-click decline. AUTH-56 exists because the consequence is
    // unrecoverable — the code is the only handle on the guest identity's data, and once it
    // is gone (or consumed by the reaper) that progress cannot be claimed by anyone, ever.
    const step = claimStep(pending(), { kind: 'decline-requested' });
    expect(step.next.confirmPending).toBe(true);
    expect(step.next.codeRetained, 'step one must not delete anything').toBe(true);
    expect(step.next.joinPermitted, 'step one must not lift the veto').toBe(false);
    expect(step.effect).toBe('none');
  });

  it('★★ BITES: a confirm with NOTHING armed is inert (the two steps are not interchangeable)', () => {
    const step = claimStep(pending({ confirmPending: false }), {
      kind: 'decline-confirmed',
      hasLiveConnection: true,
    });
    expect(step.effect).toBe('none');
    expect(step.next.codeRetained).toBe(true);
    expect(step.next.joinPermitted).toBe(false);
  });

  it('★★ BITES: an ARMED, delivered confirm deletes the code and permits joining', () => {
    const step = claimStep(pending({ confirmPending: true }), {
      kind: 'decline-confirmed',
      hasLiveConnection: true,
    });
    expect(step.effect).toBe('delete-code-and-permit-join');
    expect(step.next.codeRetained).toBe(false);
    expect(step.next.joinPermitted).toBe(true);
    expect(step.next.confirmPending).toBe(false);
  });

  it('★ BITES: cancelling disarms and changes nothing else', () => {
    const step = claimStep(pending({ confirmPending: true }), { kind: 'decline-cancelled' });
    expect(step.effect).toBe('none');
    expect(step.next.confirmPending).toBe(false);
    expect(step.next.codeRetained).toBe(true);
    expect(step.next.joinPermitted).toBe(false);
  });

  it('★★ BITES: the confirmation copy NAMES THE IRREVERSIBLE CONSEQUENCE, and step one does not', () => {
    // ★ DELIBERATE COPY PIN — "names the irreversible consequence" is otherwise
    // unfalsifiable. The two phrases below are the contract; change them in this test ONLY
    // from the spec, never to match an implementation that wrote something else.
    //
    // WRONG IMPL KILLED: `confirmPrompt: 'Are you sure?'` — a distinct second step that
    // says nothing about what is lost, i.e. the dialog every player clicks through.
    const armed = buildClaimViewModel(pending({ confirmPending: true }), PROVIDER_OFFER);
    expect(armed.confirmPrompt, 'the armed decline must carry a prompt').toBeDefined();
    const prompt = String(armed.confirmPrompt);
    expect(
      prompt.indexOf('cannot be undone'),
      'the prompt must name the irreversibility',
    ).toBeGreaterThanOrEqual(0);
    expect(
      prompt.indexOf('guest progress'),
      'and it must name WHAT is lost',
    ).toBeGreaterThanOrEqual(0);
    expect(prompt.length).toBeGreaterThan(20);

    const unarmed = buildClaimViewModel(pending({ confirmPending: false }), PROVIDER_OFFER);
    expect(unarmed.confirmPrompt, 'an unarmed decline shows no prompt').toBeUndefined();
    expect(
      `${unarmed.title}${unarmed.body}`.indexOf('cannot be undone'),
      'the FIRST step must not already carry the confirmation copy — if it does, the two ' +
        'steps are not distinct',
    ).toBe(-1);
  });
});

// ===========================================================================
// AUTH-48 — sign-in-failed routes HERE, with distinct copy.
// ===========================================================================

describe('claimModel AUTH-48: a failed first-time sign-in routes into the claim UI with distinct copy', () => {
  it('★★ BITES: the vocabulary accepts `sign-in-failed` and the model reaches its own phase', () => {
    // "a first-time claim-flow redirect whose code exchange fails is not
    // 'session expired' — there was no prior session to expire." The mirror assertion (the
    // session model cannot express this event at all) lives in sessionModel.test.ts.
    expect(CLAIM_EVENT_KINDS).toContain('sign-in-failed');
    const step = claimStep(pending(), { kind: 'sign-in-failed', reason: 'sign-in-rejected' });
    expect(step.next.phase).toBe('sign-in-failed');
    expect(step.next.signInReason).toBe('sign-in-rejected');
  });

  it('★★ BITES: a failed sign-in does NOT delete the claim code or lift the veto', () => {
    // The player can try signing in again; their guest progress must still be claimable.
    // WRONG IMPL KILLED: treating a sign-in failure as a claim failure and running the
    // delete bucket — the code would be gone and the guest data stranded, over a
    // recoverable provider hiccup.
    const step = claimStep(pending(), {
      kind: 'sign-in-failed',
      reason: 'auth-service-unreachable',
    });
    expect(step.next.codeRetained).toBe(true);
    expect(step.next.joinPermitted).toBe(false);
    expect(step.effect).toBe('none');
  });

  it('★★ BITES: the sign-in-failed copy is DISTINCT from the pending and rejected copy', () => {
    // "a distinct sign-in-failed outcome through the claim UI". Reusing the generic reject
    // copy would tell a player whose SIGN-IN failed that their CLAIM was rejected — and the
    // remedy for the two is different (retry the provider vs. give up on the claim).
    const signInFailed = buildClaimViewModel(
      stateOf({ phase: 'sign-in-failed', signInReason: 'sign-in-rejected' }),
      PROVIDER_OFFER,
    );
    const pendingVm = buildClaimViewModel(pending(), PROVIDER_OFFER);
    const rejectedVm = buildClaimViewModel(
      stateOf({ phase: 'rejected', outcome: 'retain-destination-terminal', codeRetained: true }),
      PROVIDER_OFFER,
    );
    expect(signInFailed.visible).toBe(true);
    expect(signInFailed.body.length).toBeGreaterThan(0);
    expect(signInFailed.body).not.toBe(pendingVm.body);
    expect(signInFailed.body).not.toBe(rejectedVm.body);
    expect(signInFailed.title).not.toBe(rejectedVm.title);
  });

  it('★ BITES: the classified reason reaches the copy path but the raw vocabulary is never rendered verbatim as the whole body', () => {
    // AUTH-57 keeps the reason a static token like `sign-in-rejected`; showing that token
    // to a player is a bug of a different kind. Two different reasons must be
    // distinguishable in the copy, without the copy BEING the token.
    const a = buildClaimViewModel(
      stateOf({ phase: 'sign-in-failed', signInReason: 'sign-in-rejected' }),
      PROVIDER_OFFER,
    );
    const b = buildClaimViewModel(
      stateOf({ phase: 'sign-in-failed', signInReason: 'auth-service-unreachable' }),
      PROVIDER_OFFER,
    );
    expect(a.body).not.toBe('sign-in-rejected');
    expect(b.body).not.toBe('auth-service-unreachable');
    expect(a.body).not.toBe(b.body);
  });
});

// ===========================================================================
// First-run multi-device nudge — once per tab.
// ===========================================================================

describe('claimModel first-run nudge: shown once per tab on the first claim-UI open', () => {
  it('★★ BITES: the first open with an unseen flag shows the nudge; the second open does not', () => {
    // "shown once per tab the first time the claim UI is opened (tracked by a boolean in
    // the same mr.claimCode.v1 storage namespace, not a new key)". The STORAGE half is
    // claimCode.test.ts's; the model receives the flag as an input so it stays pure — and
    // the model needs its OWN latch too, because a tab that opens the UI twice before the
    // flag is written back would otherwise nag twice.
    const first = claimStep(CLAIM_INITIAL, { kind: 'claim-ui-opened', nudgeAlreadySeen: false });
    expect(first.next.showFirstRunNudge).toBe(true);
    expect(first.next.nudgeShown, 'the model latches so a re-open in the same tab is quiet').toBe(
      true,
    );

    const second = claimStep(first.next, { kind: 'claim-ui-opened', nudgeAlreadySeen: false });
    expect(second.next.showFirstRunNudge, 'the second open in the same tab must be quiet').toBe(
      false,
    );
  });

  it('★★ BITES: a tab whose stored flag is already set never shows the nudge', () => {
    const step = claimStep(CLAIM_INITIAL, { kind: 'claim-ui-opened', nudgeAlreadySeen: true });
    expect(step.next.showFirstRunNudge).toBe(false);
    expect(step.next.nudgeShown).toBe(true);
  });

  it('★★ BITES: the nudge copy is the ADR-quoted sentence, and it appears ONLY when the flag says so', () => {
    // ★ DELIBERATE COPY PIN: ADR-0182 D16 quotes this sentence verbatim, so it IS the
    // contract, not a paraphrase. Its content is load-bearing — a player who claims on a
    // second device would otherwise expect progress from the first one to follow.
    const NUDGE = 'Guest progress transfers only from the device you claim it on.';
    const shown = buildClaimViewModel(
      pending({ showFirstRunNudge: true, nudgeShown: true }),
      PROVIDER_OFFER,
    );
    expect(String(shown.nudge)).toBe(NUDGE);
    const quiet = buildClaimViewModel(
      pending({ showFirstRunNudge: false, nudgeShown: true }),
      PROVIDER_OFFER,
    );
    expect(quiet.nudge).toBeUndefined();
  });

  it('★★ BITES: opening the UI is a VISIBLE transition (hidden → prompt) yet never clobbers an in-progress claim', () => {
    // (1) the corrected positive: from the initial hidden state, opening IS a transition — into
    //     the new visible 'prompt' phase. WRONG IMPL KILLED: the model stays 'hidden' (the bug).
    const opened = claimStep(CLAIM_INITIAL, {
      kind: 'claim-ui-opened',
      nudgeAlreadySeen: true,
    }).next;
    expect(opened.phase, 'claim-ui-opened must make a hidden model VISIBLE — hidden → prompt').toBe(
      'prompt',
    );

    // (2) the safety coverage the old test carried, kept verbatim: opening the overlay while a
    //     claim is already in progress must not delete the code, lift the veto, or disarm a
    //     decline confirmation the player already reached. The resulting phase is NOT asserted
    //     equal to the prior one (that is the ambiguity the revision removes), only that opening
    //     never drops an active claim back to the invisible 'hidden' state.
    const before = pending({ confirmPending: true });
    const after = claimStep(before, { kind: 'claim-ui-opened', nudgeAlreadySeen: true }).next;
    expect(after.phase, 'opening an in-progress claim must never make it invisible again').not.toBe(
      'hidden',
    );
    expect(after.codeRetained, 'opening must not delete the live code').toBe(before.codeRetained);
    expect(after.joinPermitted, 'opening must not lift the veto').toBe(before.joinPermitted);
    expect(after.confirmPending, 'opening must not disarm an armed decline confirmation').toBe(
      before.confirmPending,
    );
  });
});

// ===========================================================================
// M21b-2 UI-completion review — `claim-ui-opened` opens a VISIBLE prompt.
//
// Two reviews found the claim/sign-in flow was fully built but UNREACHABLE from the UI:
// `claim-ui-opened` returned phase 'hidden', so buildClaimViewModel(...).visible was false
// and the overlay opened onto nothing. The fix is a new 'prompt' phase, entered by
// claim-ui-opened, whose view model is VISIBLE and reuses the pending (claim-invitation)
// copy.
// ===========================================================================

describe('claimModel M21b-2 review: claim-ui-opened enters a visible prompt phase', () => {
  it('★★ BITES: claim-ui-opened from the initial state reaches phase `prompt` and its view model is VISIBLE', () => {
    // WRONG IMPL KILLED (a) ★ THE NAMED BUG: `claim-ui-opened` returns phase 'hidden'. The menu
    //   'account' leaf and KeyC both open the overlay onto an invisible view model, so the whole
    //   claim/sign-in feature — built and behaviourally tested — is dark from the UI.
    // WRONG IMPL KILLED (b): a 'prompt' phase whose buildClaimViewModel(...).visible is false —
    //   the same dark overlay, one indirection later.
    const step = claimStep(CLAIM_INITIAL, { kind: 'claim-ui-opened', nudgeAlreadySeen: false });
    expect(step.next.phase, 'claim-ui-opened must enter the new visible prompt phase').toBe(
      'prompt',
    );
    expect(
      buildClaimViewModel(step.next, PROVIDER_OFFER).visible,
      'the prompt view model must be VISIBLE — this is the whole content of the bug the reviews found',
    ).toBe(true);
  });

  it('★★ BITES: the prompt view model reuses the existing PENDING copy (title AND body)', () => {
    // ★ COPY PIN (from the contract): the prompt shows the claim invitation, which is the SAME
    // title/body the code-pending view model already renders. WRONG IMPL KILLED: a prompt whose
    // body is empty or a placeholder — the overlay would open visible but say nothing, which is
    // indistinguishable to the player from the dark-overlay bug this slice closes.
    const prompt = buildClaimViewModel(
      claimStep(CLAIM_INITIAL, { kind: 'claim-ui-opened', nudgeAlreadySeen: true }).next,
      PROVIDER_OFFER,
    );
    const pendingVm = buildClaimViewModel(pending(), PROVIDER_OFFER);
    expect(prompt.title, 'the prompt title reuses the PENDING copy').toBe(pendingVm.title);
    expect(prompt.body, 'the prompt body reuses the PENDING copy').toBe(pendingVm.body);
    expect(prompt.body.length, 'anti-vacuity: the shared copy is non-empty').toBeGreaterThan(0);
  });

  it('★★ BITES: the first-run nudge still shows exactly once — on the FIRST prompt open, latched by nudgeShown', () => {
    // The nudge-once contract must survive the phase change: an unseen flag shows
    // the nudge on the first open and latches; a re-open in the same tab is quiet; and a tab whose
    // stored flag is already set never shows it — all while the phase is now the visible 'prompt'.
    // WRONG IMPL KILLED: the phase change resets or re-fires the nudge latch, so the multi-device
    // warning nags on every open.
    const NUDGE = 'Guest progress transfers only from the device you claim it on.';

    const first = claimStep(CLAIM_INITIAL, {
      kind: 'claim-ui-opened',
      nudgeAlreadySeen: false,
    }).next;
    expect(first.phase).toBe('prompt');
    expect(first.showFirstRunNudge, 'first open with an unseen flag shows the nudge').toBe(true);
    expect(first.nudgeShown, 'and the model latches it').toBe(true);
    expect(
      String(buildClaimViewModel(first, PROVIDER_OFFER).nudge),
      'the prompt VM renders the ADR-quoted nudge',
    ).toBe(NUDGE);

    const second = claimStep(first, { kind: 'claim-ui-opened', nudgeAlreadySeen: false }).next;
    expect(second.showFirstRunNudge, 'a re-open in the same tab is quiet').toBe(false);

    const alreadySeen = claimStep(CLAIM_INITIAL, {
      kind: 'claim-ui-opened',
      nudgeAlreadySeen: true,
    }).next;
    expect(
      alreadySeen.phase,
      'the phase is still the visible prompt even when the nudge is quiet',
    ).toBe('prompt');
    expect(alreadySeen.showFirstRunNudge, 'an already-seen nudge never shows').toBe(false);
  });
});

// ===========================================================================
// Purity + totality.
// ===========================================================================

describe('claimModel: purity and totality', () => {
  it('★★ BITES (exhaustive): claimStep never mutates its input and always returns a well-formed state', () => {
    for (const state of SWEEP_STATES) {
      for (const event of EVENTS) {
        const before = JSON.stringify(state);
        const step = claimStep(state, event);
        expect(JSON.stringify(state), `mutated by ${event.kind}`).toBe(before);
        expect(typeof step.next.codeRetained, JSON.stringify(event)).toBe('boolean');
        expect(typeof step.next.joinPermitted, JSON.stringify(event)).toBe('boolean');
        expect(typeof step.next.confirmPending, JSON.stringify(event)).toBe('boolean');
        expect(() => buildClaimViewModel(step.next, PROVIDER_OFFER)).not.toThrow();
        expect(() => buildClaimViewModel(step.next, NO_OFFER)).not.toThrow();
      }
    }
  });

  it('★ BITES: the exported event vocabulary is exactly the eleven kinds the reducer handles', () => {
    // The AUTH-55 no-timer test quantifies over this list, so a kind that exists in the
    // union but not in the list is invisible to it — the exact shape a "temporary"
    // auto-resume event would take.
    expect([...CLAIM_EVENT_KINDS].sort()).toEqual(
      [
        'claim-awaiting-account',
        'claim-pending',
        'claim-rejected',
        'claim-succeeded',
        'claim-ui-opened',
        'decline-cancelled',
        'decline-confirmed',
        'decline-requested',
        'join-requested',
        'retry-join-requested',
        'sign-in-failed',
      ].sort(),
    );
  });

  it('★ BITES: classifyClaimReject is total over arbitrary input and never throws', () => {
    fc.assert(
      fc.property(fc.string(), (message) => {
        expect(CLAIM_REJECT_OUTCOMES).toContain(classifyClaimReject(message));
      }),
    );
  });
});

// ===========================================================================
// AUTH-55 SOURCE SCAN — the model owns no clock.
//
// WHY BOTH THIS AND THE VOCABULARY TEST: the vocabulary test proves no time can
// ENTER through the reducer's alphabet. It cannot see a module that reaches
// `Date.now()` (or arms a `setTimeout`) internally — a `buildClaimViewModel` that
// hides the decline button "after 60 s" is invisible to every behavioural
// assertion above and is exactly the elapsed-time resumption AUTH-55 forbids.
//
// NAMED RESIDUAL, same honesty as the G30 scans: a substring scan cannot see
// `globalThis['Date']` or a clock injected through a parameter this file does not
// know about. What it guarantees is that the shipped source does not NAME a clock.
// ===========================================================================

const CLAIM_MODEL_TS_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'claimModel.ts',
);

function readSourceOrThrow(filePath: string): string {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (err) {
    // Fail loud — a missing file must never make a scan vacuously pass.
    throw new Error(`could not read ${filePath} — ${String(err)}`);
  }
}

function countOccurrences(src: string, needle: string): number {
  return src.split(needle).length - 1;
}

/** Copied in behaviour from connection.test.ts:95-122 so the source scans cannot drift. */
function stripComments(src: string): string {
  let withoutBlocks = '';
  let i = 0;
  for (;;) {
    const start = src.indexOf('/*', i);
    if (start === -1) {
      withoutBlocks += src.slice(i);
      break;
    }
    withoutBlocks += src.slice(i, start);
    const end = src.indexOf('*/', start + 2);
    if (end === -1) break;
    i = end + 2;
  }
  return withoutBlocks
    .split('\n')
    .map((line) => {
      const j = line.indexOf('//');
      return j === -1 ? line : line.slice(0, j);
    })
    .join('\n');
}

describe('AUTH-55 source scan: claimModel.ts names no clock and schedules nothing', () => {
  it('★ CALIBRATION: the stripper is not vacuous, and claimModel.ts carries no scheme literal', () => {
    // The scheme pin closes `stripComments`'s quote blindness: it truncates each
    // line at the first two-slash token, so a live line carrying a URL would hide
    // whatever follows it from the bans below.
    const fixture = [
      'const live = 1;',
      '// setTimeout(f, 60000)',
      '/* Date.now() */ const also = 2;',
    ].join('\n');
    const strippedFixture = stripComments(fixture);
    expect(countOccurrences(strippedFixture, 'setTimeout')).toBe(0);
    expect(countOccurrences(strippedFixture, 'Date.now')).toBe(0);
    expect(countOccurrences(strippedFixture, 'const live = 1;')).toBe(1);
    expect(countOccurrences(strippedFixture, 'const also = 2;')).toBe(1);
    expect(countOccurrences(readSourceOrThrow(CLAIM_MODEL_TS_PATH), ':' + '//')).toBe(0);
  });

  it('★★ BITES: zero Date.now / new Date / setTimeout / setInterval / performance.now / requestAnimationFrame', () => {
    const stripped = stripComments(readSourceOrThrow(CLAIM_MODEL_TS_PATH));
    // Anti-vacuity first: a stub (or a stripper that ate everything) satisfies every zero.
    expect(
      countOccurrences(stripped, 'export'),
      'the scanned source must export something',
    ).toBeGreaterThanOrEqual(5);
    expect(
      countOccurrences(stripped, 'claimStep'),
      'and it must define the reducer',
    ).toBeGreaterThanOrEqual(1);

    for (const banned of [
      'Date.now',
      'new Date',
      'setTimeout',
      'setInterval',
      'performance.now',
      'requestAnimationFrame',
      'nowMs',
      'elapsedMs',
    ]) {
      expect(
        countOccurrences(stripped, banned),
        `claimModel.ts must never name "${banned}" — AUTH-55 forbids client-side elapsed ` +
          'time as grounds to resume automatic join_game while a claim code is outstanding',
      ).toBe(0);
    }
  });
});

// ===========================================================================
// BUG-claim-overlay-action-buttons-hidden-unlabelled: the view model says WHICH of the
// five action buttons a player can operate in each state, so the view can show them.
// Oracle: the claim flow's own copy — the prompt says "Sign in … or decline"; declining is
// two-step (confirm / cancel); join is offered exactly when the join veto is lifted.
// ===========================================================================
describe('buildClaimViewModel actions (which claim buttons are operable)', () => {
  const run = (...events: ClaimEvent[]): ClaimModelState =>
    events.reduce((s, e) => claimStep(s, e).next, CLAIM_INITIAL);
  const opened: ClaimEvent = { kind: 'claim-ui-opened', nudgeAlreadySeen: true };
  const none = {
    signIn: false,
    join: false,
    decline: false,
    declineConfirm: false,
    declineCancel: false,
  };

  it('hidden: no action is operable', () => {
    expect(buildClaimViewModel(CLAIM_INITIAL, PROVIDER_OFFER).actions).toEqual(none);
  });

  it('prompt (a fresh guest opened the overlay): sign in or decline', () => {
    expect(buildClaimViewModel(run(opened), PROVIDER_OFFER).actions).toEqual({
      ...none,
      signIn: true,
      decline: true,
    });
  });

  it('sign-in-failed: sign in again or decline; re-opening lands on the same pair', () => {
    const failed = run(opened, { kind: 'sign-in-failed', reason: 'transient-error' });
    expect(buildClaimViewModel(failed, PROVIDER_OFFER).actions).toEqual({
      ...none,
      signIn: true,
      decline: true,
    });
    expect(buildClaimViewModel(claimStep(failed, opened).next, PROVIDER_OFFER).actions).toEqual({
      ...none,
      signIn: true,
      decline: true,
    });
  });

  it('decline step one arms ONLY confirm + cancel; cancel returns to the prompt pair', () => {
    const armed = run(opened, { kind: 'decline-requested' });
    expect(
      buildClaimViewModel(armed, PROVIDER_OFFER).confirmPrompt,
      'an armed decline from the PROMPT must show the confirmation copy (the buttons alone do ' +
        'not say what is lost)',
    ).toBeDefined();
    expect(buildClaimViewModel(armed, PROVIDER_OFFER).actions).toEqual({
      ...none,
      declineConfirm: true,
      declineCancel: true,
    });
    const cancelled = claimStep(armed, { kind: 'decline-cancelled' }).next;
    expect(buildClaimViewModel(cancelled, PROVIDER_OFFER).actions).toEqual({
      ...none,
      signIn: true,
      decline: true,
    });
  });

  it('a confirmed decline lifts the veto: only join remains', () => {
    const declined = run(
      opened,
      { kind: 'decline-requested' },
      { kind: 'decline-confirmed', hasLiveConnection: true },
    );
    expect(buildClaimViewModel(declined, PROVIDER_OFFER).actions).toEqual({ ...none, join: true });
  });

  it('code-pending / awaiting-account: the claim is in flight — decline only', () => {
    const pendingState = run({ kind: 'claim-pending', code: 'a'.repeat(64) });
    expect(buildClaimViewModel(pendingState, PROVIDER_OFFER).actions).toEqual({
      ...none,
      decline: true,
    });
    const awaiting = claimStep(pendingState, { kind: 'claim-awaiting-account' }).next;
    expect(buildClaimViewModel(awaiting, PROVIDER_OFFER).actions).toEqual({
      ...none,
      decline: true,
    });
  });

  it('claimed: join only', () => {
    const claimed = run(
      { kind: 'claim-pending', code: 'a'.repeat(64) },
      { kind: 'claim-succeeded' },
    );
    expect(buildClaimViewModel(claimed, PROVIDER_OFFER).actions).toEqual({ ...none, join: true });
  });

  it('rejected: a code-deleting reject offers join; a code-retaining reject offers decline', () => {
    const deleting = run(
      { kind: 'claim-pending', code: 'a'.repeat(64) },
      { kind: 'claim-rejected', message: 'code expired', claimedFrom: undefined },
    );
    expect(buildClaimViewModel(deleting, PROVIDER_OFFER).actions).toEqual({ ...none, join: true });
    const retaining = run(
      { kind: 'claim-pending', code: 'a'.repeat(64) },
      { kind: 'claim-rejected', message: 'already in an ongoing battle', claimedFrom: undefined },
    );
    expect(buildClaimViewModel(retaining, PROVIDER_OFFER).actions).toEqual({
      ...none,
      decline: true,
    });
  });
});

// ===========================================================================
// 21r-b2 — the claim overlay's copy resolves through the typed i18n catalog (en + fr).
//
// SOURCE OF TRUTH — spec 21r-b2: "WHEN any claim-overlay or privacy-surface text renders THE
// CLIENT SHALL source it from the typed catalog (en+fr), with no raw string literals reaching the
// DOM". claimView.ts writes the view model's title / body / confirmPrompt / nudge / feedback
// straight to textContent, so the view model IS the rendered text.
//
// The expected KEY for every arm is hand-written from the 21r-b2 plan's roster table, never
// derived from claimModel.ts. `./claimModel` is imported at the top of this file, BEFORE any
// `setLocale('fr')` below, so copy resolved at MODULE LOAD (which freezes the locale the module
// was imported under) still renders English under fr and fails the fr sweep. Whether each fr
// value differs from its en twin is catalogParity.test.ts's job, not this file's.
// ===========================================================================

/** One projected view model and the catalog key each copy field must resolve to. An absent
 *  `confirmPrompt` / `nudge` means that field must be `undefined`. An absent `offer` projects
 *  under PROVIDER_OFFER, whose Sign In label is the `claim.signInWithProvider` entry; under
 *  NO_OFFER the label must be `undefined`. */
interface ClaimCopyCase {
  readonly where: string;
  readonly state: ClaimModelState;
  readonly offer?: SignInOffer;
  readonly title: string;
  readonly body: string;
  readonly confirmPrompt?: string;
  readonly nudge?: string;
}

const PENDING_COPY = { title: 'claim.pending.title', body: 'claim.pending.body' } as const;
const SIGN_IN_FAILED_TITLE = 'claim.signInFailed.title';

function rejectedWith(outcome: ClaimRejectOutcome | undefined): ClaimModelState {
  return stateOf({ phase: 'rejected', outcome, codeRetained: true });
}

function signInFailedWith(signInReason: string | undefined): ClaimModelState {
  return stateOf({ phase: 'sign-in-failed', signInReason });
}

/** EVERY phase (incl. `hidden`), every reject outcome (incl. `undefined`), every sign-in reason
 *  (the four known ones, an unknown token, `undefined`, and three Object.prototype names), the
 *  armed decline confirmation and the first-run nudge frame. */
const CLAIM_COPY_CASES: readonly ClaimCopyCase[] = [
  { where: 'hidden (the initial state)', state: CLAIM_INITIAL, ...PENDING_COPY },
  { where: 'prompt', state: stateOf({ phase: 'prompt' }), ...PENDING_COPY },
  {
    where: 'prompt with no sign-in offer',
    state: stateOf({ phase: 'prompt' }),
    offer: NO_OFFER,
    title: PENDING_COPY.title,
    body: 'claim.prompt.noProvider',
  },
  { where: 'code-pending', state: pending(), ...PENDING_COPY },
  {
    where: 'code-pending with no sign-in offer',
    state: pending(),
    offer: NO_OFFER,
    ...PENDING_COPY,
  },
  {
    where: 'awaiting-account',
    state: stateOf({ phase: 'awaiting-account', codeRetained: true }),
    title: 'claim.awaiting.title',
    body: 'claim.awaiting.body',
  },
  {
    where: 'claimed',
    state: stateOf({ phase: 'claimed', joinPermitted: true }),
    title: 'claim.claimed.title',
    body: 'claim.claimed.body',
  },
  {
    where: 'rejected: delete-code-and-permit-join',
    state: rejectedWith('delete-code-and-permit-join'),
    title: 'claim.reject.unusable.title',
    body: 'claim.reject.unusable.body',
  },
  {
    where: 'rejected: retain-destination-terminal',
    state: rejectedWith('retain-destination-terminal'),
    title: 'claim.reject.destination.title',
    body: 'claim.reject.destination.body',
  },
  {
    where: 'rejected: retain-transient-no-autoretry',
    state: rejectedWith('retain-transient-no-autoretry'),
    title: 'claim.reject.transient.title',
    body: 'claim.reject.transient.body',
  },
  {
    where: 'rejected: retain-not-claim-specific',
    state: rejectedWith('retain-not-claim-specific'),
    title: 'claim.reject.generic.title',
    body: 'claim.reject.generic.body',
  },
  {
    where: 'rejected: outcome undefined',
    state: rejectedWith(undefined),
    title: 'claim.reject.generic.title',
    body: 'claim.reject.generic.body',
  },
  // Kills explicit `case 'retain-not-claim-specific': case undefined:` arms with no `default:` —
  // an untyped null then yields no copy and buildClaimViewModel throws in the render path.
  {
    where: 'rejected: an outcome outside the type (null) degrades to the generic copy',
    state: rejectedWith(null as never),
    title: 'claim.reject.generic.title',
    body: 'claim.reject.generic.body',
  },
  {
    where: 'sign-in-failed: sign-in-rejected',
    state: signInFailedWith('sign-in-rejected'),
    title: SIGN_IN_FAILED_TITLE,
    body: 'claim.signInFailed.rejected',
  },
  {
    where: 'sign-in-failed: sign-in-expired',
    state: signInFailedWith('sign-in-expired'),
    title: SIGN_IN_FAILED_TITLE,
    body: 'claim.signInFailed.expired',
  },
  {
    where: 'sign-in-failed: sign-in-declined',
    state: signInFailedWith('sign-in-declined'),
    title: SIGN_IN_FAILED_TITLE,
    body: 'claim.signInFailed.declined',
  },
  {
    where: 'sign-in-failed: auth-service-unreachable',
    state: signInFailedWith('auth-service-unreachable'),
    title: SIGN_IN_FAILED_TITLE,
    body: 'claim.signInFailed.unreachable',
  },
  {
    where: 'sign-in-failed: an unrecognised reason token',
    state: signInFailedWith('transient-error'),
    title: SIGN_IN_FAILED_TITLE,
    body: 'claim.signInFailed.fallback',
  },
  {
    where: 'sign-in-failed: reason undefined',
    state: signInFailedWith(undefined),
    title: SIGN_IN_FAILED_TITLE,
    body: 'claim.signInFailed.fallback',
  },
  {
    where: "sign-in-failed: reason 'constructor' (an Object.prototype name)",
    state: signInFailedWith('constructor'),
    title: SIGN_IN_FAILED_TITLE,
    body: 'claim.signInFailed.fallback',
  },
  {
    where: "sign-in-failed: reason 'toString' (an Object.prototype name)",
    state: signInFailedWith('toString'),
    title: SIGN_IN_FAILED_TITLE,
    body: 'claim.signInFailed.fallback',
  },
  {
    where: "sign-in-failed: reason '__proto__' (an Object.prototype name)",
    state: signInFailedWith('__proto__'),
    title: SIGN_IN_FAILED_TITLE,
    body: 'claim.signInFailed.fallback',
  },
  {
    where: 'armed decline from code-pending',
    state: pending({ confirmPending: true }),
    ...PENDING_COPY,
    confirmPrompt: 'claim.decline.confirmPrompt',
  },
  {
    where: 'armed decline from the prompt',
    state: stateOf({ phase: 'prompt', confirmPending: true }),
    ...PENDING_COPY,
    confirmPrompt: 'claim.decline.confirmPrompt',
  },
  {
    where: 'the first-run nudge frame',
    state: stateOf({ phase: 'prompt', nudgeShown: true, showFirstRunNudge: true }),
    ...PENDING_COPY,
    nudge: 'claim.nudge',
  },
];

/** A `claimStep` that writes feedback, and the key that feedback must resolve to. */
interface ClaimFeedbackCase {
  readonly where: string;
  readonly state: ClaimModelState;
  readonly event: ClaimEvent;
  readonly key: string;
}

/** The veto line (both join actions) and the three no-live-connection arms (AUTH-59). */
const CLAIM_FEEDBACK_CASES: readonly ClaimFeedbackCase[] = [
  {
    where: 'join while the claim vetoes joining',
    state: pending(),
    event: { kind: 'join-requested', hasLiveConnection: true },
    key: 'claim.feedback.veto',
  },
  {
    where: 'retry-join while the claim vetoes joining',
    state: pending(),
    event: { kind: 'retry-join-requested', hasLiveConnection: true },
    key: 'claim.feedback.veto',
  },
  {
    where: 'join with no live connection',
    state: stateOf({ phase: 'claimed', joinPermitted: true }),
    event: { kind: 'join-requested', hasLiveConnection: false },
    key: 'chrome.feedback.disconnected',
  },
  {
    where: 'retry-join with no live connection',
    state: stateOf({ phase: 'claimed', joinPermitted: true }),
    event: { kind: 'retry-join-requested', hasLiveConnection: false },
    key: 'chrome.feedback.disconnected',
  },
  {
    where: 'an armed decline confirmed with no live connection',
    state: pending({ confirmPending: true }),
    event: { kind: 'decline-confirmed', hasLiveConnection: false },
    key: 'chrome.feedback.disconnected',
  },
];

/** Assert every claim-copy arm against `catalog` (the locale the caller already switched to).
 *  Returns the number of arms checked so the caller can pin anti-vacuity. */
function expectClaimCopyFrom(catalog: Readonly<Record<string, unknown>>, locale: string): number {
  let checked = 0;
  const signInWithProvider = catalogFunction(catalog, locale, 'claim.signInWithProvider');
  for (const c of CLAIM_COPY_CASES) {
    const offer = c.offer ?? PROVIDER_OFFER;
    const vm = buildClaimViewModel(c.state, offer);
    expect(vm.title, `${locale} / ${c.where}: title must be ${c.title}`).toBe(
      catalogString(catalog, locale, c.title),
    );
    if (offer.kind === 'provider') {
      expect(
        vm.signInLabel,
        `${locale} / ${c.where}: the Sign In label must be claim.signInWithProvider`,
      ).toBe(signInWithProvider({ provider: offer.name }));
    } else {
      expect(vm.signInLabel, `${locale} / ${c.where}: no Sign In label`).toBeUndefined();
    }
    expect(vm.body, `${locale} / ${c.where}: body must be ${c.body}`).toBe(
      catalogString(catalog, locale, c.body),
    );
    if (c.confirmPrompt === undefined) {
      expect(vm.confirmPrompt, `${locale} / ${c.where}: no confirmation prompt`).toBeUndefined();
    } else {
      expect(
        vm.confirmPrompt,
        `${locale} / ${c.where}: confirmPrompt must be ${c.confirmPrompt}`,
      ).toBe(catalogString(catalog, locale, c.confirmPrompt));
    }
    if (c.nudge === undefined) {
      expect(vm.nudge, `${locale} / ${c.where}: no nudge`).toBeUndefined();
    } else {
      expect(vm.nudge, `${locale} / ${c.where}: nudge must be ${c.nudge}`).toBe(
        catalogString(catalog, locale, c.nudge),
      );
    }
    checked += 1;
  }
  for (const c of CLAIM_FEEDBACK_CASES) {
    const expected = catalogString(catalog, locale, c.key);
    const step = claimStep(c.state, c.event);
    expect(step.effect, `${locale} / ${c.where}: the action must not act`).toBe('none');
    expect(step.next.feedback, `${locale} / ${c.where}: feedback must be ${c.key}`).toBe(expected);
    expect(
      buildClaimViewModel(step.next, PROVIDER_OFFER).feedback,
      `${locale} / ${c.where}: the view model must carry that same feedback line`,
    ).toBe(expected);
    checked += 1;
  }
  return checked;
}

describe('claimModel 21r-b2: every claim-overlay string resolves through the typed catalog, en and fr', () => {
  afterEach(() => {
    setLocale('en');
  });

  it('[21R-B2-CLAIM-FR] under fr, every phase / outcome / sign-in reason, the armed confirmation, the nudge, the veto line and the three disconnected arms render their CATALOG_FR entry', () => {
    // WRONG IMPL KILLED (1) ★: the raw English literals left in claimModel.ts — every arm below
    //   renders English under fr.
    // WRONG IMPL KILLED (2): copy resolved at module load (`const PENDING_TITLE = t(...)`) — the
    //   module was imported under en, so the resolved value is English for the tab's lifetime.
    // WRONG IMPL KILLED (3): a wrong key on one arm (destination copy on the transient bucket, the
    //   rejected body for the expired link) — each arm is compared with its OWN key.
    // WRONG IMPL KILLED (4): a lookup table indexed by the raw reason (`TABLE[reason] ?? fallback`)
    //   — 'constructor' / 'toString' / '__proto__' read Object.prototype members instead of
    //   falling back, and the body renders a function or an object.
    // WRONG IMPL KILLED (5): the veto or disconnected feedback left as a raw English literal while
    //   the overlay text moved — the feedback arms are swept in the same locale.
    setLocale('fr');
    const checked = expectClaimCopyFrom(FR_CATALOG, 'fr');
    expect(checked, 'ANTI-VACUITY: every copy arm and every feedback arm was checked').toBe(
      CLAIM_COPY_CASES.length + CLAIM_FEEDBACK_CASES.length,
    );
  });

  it('21r-b2 CLAIM-EN: under en, the same sweep renders each CATALOG_EN entry byte for byte', () => {
    // Pins WHICH en entry each arm renders; catalog.test.ts's EXPECTED_PLAIN pins those entries to
    // the pre-migration bytes, so together they are the en byte pin at the site.
    // WRONG IMPL KILLED (1): an arm wired to a wrong-but-existing key under en (the transient body
    //   on the generic bucket) — every arm is compared with its own key.
    // WRONG IMPL KILLED (2): the prototype-name reasons rendering a function / object (the
    //   pre-migration `SIGN_IN_FAILED_COPY[reason] ?? fallback` shape) — the fallback line is required instead.
    setLocale('en');
    const checked = expectClaimCopyFrom(EN_CATALOG, 'en');
    expect(checked, 'ANTI-VACUITY: every copy arm and every feedback arm was checked').toBe(
      CLAIM_COPY_CASES.length + CLAIM_FEEDBACK_CASES.length,
    );
  });
});

// ===========================================================================
// polish-1 P4 — a succeeded guest claim clears the stored claim code.
//
// EARS: WHEN a guest claim succeeds, THE CLIENT SHALL clear the stored claim code, so the next
// account-build connect does not re-issue `complete_guest_claim`.
//
// `claimStep` is the pure decision; main.ts's `applyClaim` performs the storage delete exactly when
// `step.effect === 'delete-code-and-permit-join'` (main.claimCode.test.ts proves that end). Today a
// `claim-succeeded` event returns effect 'none', so the consumed code stays in session storage and
// the next connect re-issues the claim. RED REASON: `step.effect` is 'none'.
//
// Pre-existing cases in this file that pinned claim-succeeded's effect to 'none': none (the AUTH-55
// sweep asserts the effect alphabet, which already contains the delete effect, and the veto-lift
// sweep already lists claim-succeeded as legitimate), so no existing case changed.
// ===========================================================================

describe('claimModel polish-1 P4: claim-succeeded deletes the stored code', () => {
  it.each([
    ['code-pending', pending()],
    ['awaiting-account', stateOf({ phase: 'awaiting-account', codeRetained: true })],
  ] as const)('POLISH1-P4-SUCCEEDED-DELETES: claim-succeeded from %s has effect delete-code-and-permit-join, lands on claimed with the code gone and joining permitted', (_label, from) => {
    // WRONG IMPL KILLED: the current effect 'none' (the consumed code stays stored and the next
    // account-build connect re-issues a claim that can only answer "invalid or already-used code");
    // an effect 'join' (joins without clearing the code); a delete effect with the state left
    // code-retained or join-vetoed (the model and the storage disagree).
    const step = claimStep(from, { kind: 'claim-succeeded' });
    expect(step.effect).toBe('delete-code-and-permit-join');
    expect(step.next.phase).toBe('claimed');
    expect(step.next.codeRetained, 'the model says the code is gone').toBe(false);
    expect(step.next.joinPermitted, 'and joining is permitted').toBe(true);
    expect(step.next.confirmPending).toBe(false);
    expect(step.next.outcome).toBeUndefined();
  });

  it('POLISH1-P4-SUCCEEDED-DELETES-EVERYWHERE: claim-succeeded deletes the code from every state the model can be in, and never mutates its input', () => {
    // WRONG IMPL KILLED: a delete effect only from code-pending (an awaiting-account, rejected or
    // armed-decline model that sees the success would leave the code stored).
    for (const state of SWEEP_STATES) {
      const before = JSON.stringify(state);
      const step = claimStep(state, { kind: 'claim-succeeded' });
      expect(step.effect, `from ${state.phase}`).toBe('delete-code-and-permit-join');
      expect(step.next.phase, `from ${state.phase}`).toBe('claimed');
      expect(step.next.codeRetained, `from ${state.phase}`).toBe(false);
      expect(JSON.stringify(state), `from ${state.phase}: input unchanged`).toBe(before);
    }
  });

  it('POLISH1-P4-SUCCEEDED-DELETES-CONTROL: the events that must NOT delete still do not (a retain-bucket reject, a sign-in failure, an unarmed decline confirm)', () => {
    // Control for the cases above: an impl that made EVERY step delete the code passes them.
    const retain = [
      'already has game data',
      'account already claimed',
      'cannot claim your own session',
      'close your other tab, then retry',
      'already in an ongoing battle',
      'sign in required',
      'no account',
      ALREADY_DELETED,
      'account pending deletion',
    ];
    for (const message of retain) {
      const step = claimStep(pending(), {
        kind: 'claim-rejected',
        message,
        claimedFrom: undefined,
      });
      expect(step.effect, message).toBe('none');
      expect(step.next.codeRetained, message).toBe(true);
    }
    expect(
      claimStep(pending(), { kind: 'sign-in-failed', reason: 'sign-in-rejected' }).effect,
    ).toBe('none');
    expect(
      claimStep(pending({ confirmPending: false }), {
        kind: 'decline-confirmed',
        hasLiveConnection: true,
      }).effect,
    ).toBe('none');
    expect(claimStep(pending(), { kind: 'claim-pending', code: 'a'.repeat(64) }).effect).toBe(
      'none',
    );
  });
});

// ===========================================================================
// The sign-in offer: a build with no issuer offers no Sign In; a build with one offers Sign In
// labelled with its provider name, or the issuer string when no name is set. The offer gates the
// Sign In action, writes its label and changes the prompt body; nothing else in the view model.
// ===========================================================================

const ALL_PHASES: readonly ClaimPhase[] = [
  'hidden',
  'prompt',
  'code-pending',
  'awaiting-account',
  'rejected',
  'sign-in-failed',
  'claimed',
];

/** Every phase crossed with an armed / unarmed decline and a lifted / standing join veto. */
const OFFER_MATRIX: readonly ClaimModelState[] = ALL_PHASES.flatMap((phase) =>
  [false, true].flatMap((confirmPending) =>
    [false, true].map((joinPermitted) => stateOf({ phase, confirmPending, joinPermitted })),
  ),
);

function describeState(state: ClaimModelState): string {
  return `${state.phase} (confirmPending=${state.confirmPending}, joinPermitted=${state.joinPermitted})`;
}

/** The view model with the offer-dependent fields removed: Sign In, its label, and (in the
 *  prompt phase only) the body. */
function offerIndependentFields(vm: ClaimViewModel, phase: ClaimPhase): Record<string, unknown> {
  const { signInLabel: _label, body, actions, ...rest } = vm;
  const { signIn: _signIn, ...otherActions } = actions;
  return phase === 'prompt'
    ? { ...rest, actions: otherActions }
    : { ...rest, body, actions: otherActions };
}

const RSQUO = String.fromCharCode(0x2019);
const SIGN_IN_LABEL_EN = `Sign in / create account with ${PROVIDER_NAME}`;
const NO_PROVIDER_BODY_EN =
  'Accounts are not available on this server yet. You can keep playing as a guest.';
const NO_PROVIDER_BODY_FR = `Les comptes ne sont pas encore disponibles sur ce serveur. Vous pouvez continuer à jouer en tant qu${RSQUO}invité.`;

describe('claimModel sign-in offer: the build issuer decides whether Sign In is offered and how it is labelled', () => {
  beforeEach(() => {
    setLocale('en');
  });
  afterEach(() => {
    setLocale('en');
  });

  it('signInOffer with an empty issuer offers no sign-in, whatever the provider name [ih-4.1]', () => {
    expect(signInOffer('', '')).toStrictEqual({ kind: 'none' });
    expect(signInOffer('', 'Acme ID')).toStrictEqual({ kind: 'none' });
  });

  it('signInOffer with an issuer and a provider name offers that name exactly [ih-4.1]', () => {
    expect(signInOffer('https://auth.example.test/', 'Acme ID')).toStrictEqual({
      kind: 'provider',
      name: 'Acme ID',
    });
    // The name is taken as given: surrounding spaces are not trimmed.
    expect(signInOffer('https://auth.example.test/', ' Acme ID ')).toStrictEqual({
      kind: 'provider',
      name: ' Acme ID ',
    });
  });

  it('signInOffer with an issuer and an empty provider name offers the issuer string byte for byte [ih-4.1]', () => {
    const issuer = 'https://auth.example.test/realms/mr?client=web#x';
    expect(signInOffer(issuer, '')).toStrictEqual({ kind: 'provider', name: issuer });
    // Trailing slashes are part of the issuer: the name keeps every one of them.
    expect(signInOffer('https://auth.monster-realm.invalid/', '')).toStrictEqual({
      kind: 'provider',
      name: 'https://auth.monster-realm.invalid/',
    });
    expect(signInOffer('https://auth.example//', '')).toStrictEqual({
      kind: 'provider',
      name: 'https://auth.example//',
    });
    // Only the exact empty string is "no issuer": a single space is an issuer, shown as is.
    expect(signInOffer(' ', '')).toStrictEqual({ kind: 'provider', name: ' ' });
  });

  it('signInOffer over arbitrary strings offers none iff the issuer is empty, else the provider name or the issuer when the name is empty [ih-4.1]', () => {
    const maybeEmpty = fc.oneof(fc.constant(''), fc.string());
    // One issuer arm ends in one or more slashes, the shape a real issuer URL has.
    const issuerArb = fc.oneof(
      fc.constant(''),
      fc.string(),
      fc.tuple(fc.string(), fc.constantFrom('/', '//', '///')).map(([head, tail]) => head + tail),
    );
    fc.assert(
      fc.property(issuerArb, maybeEmpty, (issuer, providerName) => {
        const offer = signInOffer(issuer, providerName);
        if (issuer === '') {
          expect(offer).toStrictEqual({ kind: 'none' });
        } else {
          expect(offer).toStrictEqual({
            kind: 'provider',
            name: providerName === '' ? issuer : providerName,
          });
        }
      }),
    );
  });

  it('with no sign-in offer, no phase offers Sign In and no view model carries a Sign In label [ih-4.2]', () => {
    expect(OFFER_MATRIX.length, 'seven phases x two decline states x two veto states').toBe(28);
    for (const state of OFFER_MATRIX) {
      const vm = buildClaimViewModel(state, NO_OFFER);
      expect(vm.actions.signIn, `${describeState(state)}: Sign In under no offer`).toBe(false);
      expect(vm.signInLabel, `${describeState(state)}: label under no offer`).toBeUndefined();
    }
    // Positive control: a provider offer does offer Sign In, in exactly the unarmed, vetoed
    // prompt and sign-in-failed states.
    const offered = OFFER_MATRIX.filter(
      (state) => buildClaimViewModel(state, PROVIDER_OFFER).actions.signIn,
    ).map(describeState);
    expect(offered).toEqual([
      describeState(stateOf({ phase: 'prompt' })),
      describeState(stateOf({ phase: 'sign-in-failed' })),
    ]);
  });

  it('the offer changes only Sign In, its label and the prompt body; a provider label is the same in every phase [ih-4.2]', () => {
    for (const state of OFFER_MATRIX) {
      const withNone = buildClaimViewModel(state, NO_OFFER);
      const withProvider = buildClaimViewModel(state, PROVIDER_OFFER);
      expect(
        offerIndependentFields(withNone, state.phase),
        `${describeState(state)}: every other field is the same under both offers`,
      ).toEqual(offerIndependentFields(withProvider, state.phase));
      expect(
        withProvider.signInLabel,
        `${describeState(state)}: the provider label depends on the offer alone`,
      ).toBe(SIGN_IN_LABEL_EN);
      if (state.phase === 'prompt') {
        expect(
          withNone.body,
          `${describeState(state)}: the prompt body follows the offer`,
        ).not.toBe(withProvider.body);
      }
    }
  });

  it('with no sign-in offer the prompt body says, in English, that accounts are not available here yet and play continues as a guest [ih-4.3]', () => {
    setLocale('en');
    const vm = buildClaimViewModel(stateOf({ phase: 'prompt' }), NO_OFFER);
    expect(vm.body).toBe(NO_PROVIDER_BODY_EN);
    expect(vm.body).toBe(catalogString(EN_CATALOG, 'en', 'claim.prompt.noProvider'));
    expect(vm.body).not.toBe(catalogString(EN_CATALOG, 'en', 'claim.pending.body'));
  });

  it('with no sign-in offer the prompt body says, in French, that accounts are not available here yet and play continues as a guest [ih-4.3]', () => {
    setLocale('fr');
    const vm = buildClaimViewModel(stateOf({ phase: 'prompt' }), NO_OFFER);
    expect(vm.body).toBe(NO_PROVIDER_BODY_FR);
    expect(vm.body).toBe(catalogString(FR_CATALOG, 'fr', 'claim.prompt.noProvider'));
    expect(vm.body).not.toBe(catalogString(FR_CATALOG, 'fr', 'claim.pending.body'));
    expect(vm.body).not.toBe(NO_PROVIDER_BODY_EN);
  });

  it('the no-provider copy is gated on the prompt phase alone: a provider prompt, and a no-offer hidden or code-pending claim, keep the pending body [ih-4.3]', () => {
    const pendingBody = catalogString(EN_CATALOG, 'en', 'claim.pending.body');
    expect(buildClaimViewModel(stateOf({ phase: 'prompt' }), PROVIDER_OFFER).body).toBe(
      pendingBody,
    );
    expect(buildClaimViewModel(pending(), NO_OFFER).body).toBe(pendingBody);
    expect(buildClaimViewModel(CLAIM_INITIAL, NO_OFFER).body).toBe(pendingBody);
    // The no-offer prompt reads the no-provider copy, and so does an armed decline in the prompt
    // (still the prompt phase).
    expect(buildClaimViewModel(stateOf({ phase: 'prompt' }), NO_OFFER).body).toBe(
      NO_PROVIDER_BODY_EN,
    );
    expect(
      buildClaimViewModel(stateOf({ phase: 'prompt', confirmPending: true }), NO_OFFER).body,
    ).toBe(NO_PROVIDER_BODY_EN);
  });
});

// ===========================================================================
// The sign-in gate: the screen a server that admits only owners puts in front of play. Its state
// machine (signInGateStep) and its projection (buildSignInGateView), read against the catalogs.
// ===========================================================================

const GATE_PHASES: readonly SignInGatePhase[] = ['hidden', 'sign-in', 'not-owned'];
const gateState = (phase: SignInGatePhase, failure?: string): SignInGateState => ({
  phase,
  failure,
});
const ACCOUNT_REQUIRED: SignInGateEvent = { kind: 'account-required' };
const OWNERSHIP_REFUSED: SignInGateEvent = { kind: 'ownership-refused' };
const JOINED: SignInGateEvent = { kind: 'joined' };
const signInFailed = (reason: string): SignInGateEvent => ({ kind: 'sign-in-failed', reason });

/** The failures a state may already carry when an event arrives. */
const PRIOR_FAILURES: readonly (string | undefined)[] = [undefined, 'sign-in-rejected', 'toString'];

/** The plan's transition table, transcribed: the phase each event leads to from each phase. */
const NEXT_PHASE: Readonly<
  Record<SignInGateEvent['kind'], Readonly<Record<SignInGatePhase, SignInGatePhase>>>
> = {
  'account-required': { hidden: 'sign-in', 'sign-in': 'sign-in', 'not-owned': 'not-owned' },
  'ownership-refused': { hidden: 'not-owned', 'sign-in': 'not-owned', 'not-owned': 'not-owned' },
  'sign-in-failed': { hidden: 'hidden', 'sign-in': 'sign-in', 'not-owned': 'not-owned' },
  joined: { hidden: 'hidden', 'sign-in': 'hidden', 'not-owned': 'hidden' },
};

/** The state the table gives for `event` from `state`. */
function expectedStep(state: SignInGateState, event: SignInGateEvent): SignInGateState {
  const phase = NEXT_PHASE[event.kind][state.phase];
  switch (event.kind) {
    case 'sign-in-failed':
      return gateState(phase, event.reason);
    case 'joined':
      return gateState(phase, undefined);
    default:
      return gateState(phase, state.failure);
  }
}

/** Step a frozen copy of `state`, assert the input is unchanged, and return the result. */
function stepFrozen(state: SignInGateState, event: SignInGateEvent): SignInGateState {
  const input = Object.freeze({ ...state });
  const next = signInGateStep(input, Object.freeze({ ...event }) as SignInGateEvent);
  expect(input, 'the input state is never mutated').toStrictEqual(state);
  return next;
}

/** The failure reasons main.ts reports, and the claim.signInFailed.* line each one reads. */
const KNOWN_FAILURE_LINES: ReadonlyArray<readonly [string, string]> = [
  ['sign-in-rejected', 'claim.signInFailed.rejected'],
  ['sign-in-expired', 'claim.signInFailed.expired'],
  ['sign-in-declined', 'claim.signInFailed.declined'],
  ['auth-service-unreachable', 'claim.signInFailed.unreachable'],
];
const failureLineKey = (reason: string): string =>
  KNOWN_FAILURE_LINES.find(([known]) => known === reason)?.[1] ?? 'claim.signInFailed.fallback';

/** Reasons no line names: they read the fallback line. */
const UNKNOWN_REASONS: readonly string[] = [
  'transient-error',
  'sign-in-off',
  'SIGN-IN-REJECTED',
  'sign-in-rejected ',
  '',
  'toString',
  '__proto__',
  'constructor',
  'hasOwnProperty',
  'valueOf',
];

const GATE_PROVIDER_OFFER: SignInOffer = { kind: 'provider', name: PROVIDER_NAME };

/** The view the plan's projection rules give, every string read from `catalog`. */
function expectedGateView(
  catalog: Readonly<Record<string, unknown>>,
  locale: string,
  state: SignInGateState,
  providerName: string,
) {
  const s = (key: string): string => catalogString(catalog, locale, key);
  const signInRow = {
    key: 'signIn',
    label: catalogFunction(catalog, locale, 'claim.signInWithProvider')({ provider: providerName }),
    description: s('claim.gate.signIn.desc'),
  };
  const storeRow = {
    key: 'store',
    label: s('claim.gate.store.title'),
    description: s('claim.gate.store.desc'),
  };
  const notOwned = state.phase === 'not-owned';
  const line =
    state.failure !== undefined
      ? { kind: 'error', text: s(failureLineKey(state.failure)) }
      : notOwned
        ? { kind: 'error', text: s('claim.gate.notOwned.body') }
        : { kind: 'info', text: s('claim.gate.signIn.body') };
  return {
    title: notOwned ? s('claim.gate.notOwned.title') : s('claim.gate.signIn.title'),
    line,
    rows: notOwned ? [signInRow, storeRow] : [signInRow],
    stays: s('claim.gate.stays'),
  };
}

describe('the sign-in gate model: signInGateStep follows the transition table', () => {
  afterEach(() => {
    setLocale('en');
  });

  it('exports the gate initial state as hidden with no failure, the step, the projection and the store URL [acs-7.1]', () => {
    // WRONG IMPL KILLED: an initial state that opens the gate, or carries a failure; the store URL
    // pointed anywhere but the Steam store.
    expect(typeof signInGateStep).toBe('function');
    expect(typeof buildSignInGateView).toBe('function');
    expect(SIGN_IN_GATE_INITIAL).toStrictEqual({ phase: 'hidden', failure: undefined });
    expect(OWNERSHIP_STORE_URL).toBe('https://store.steampowered.com/');
  });

  it('account-required raises the sign-in phase from hidden and from sign-in, leaves not-owned as it is, and keeps the failure [acs-7.1]', () => {
    // WRONG IMPL KILLED: account-required dropping a not-owned screen back to plain sign-in (a
    // reconnect after a refusal would hide the store link); a failure cleared by it.
    for (const phase of GATE_PHASES) {
      for (const failure of PRIOR_FAILURES) {
        const from = gateState(phase, failure);
        expect(stepFrozen(from, ACCOUNT_REQUIRED), `${phase}/${String(failure)}`).toStrictEqual(
          expectedStep(from, ACCOUNT_REQUIRED),
        );
      }
    }
    expect(stepFrozen(gateState('hidden'), ACCOUNT_REQUIRED)).toStrictEqual(
      gateState('sign-in', undefined),
    );
    expect(stepFrozen(gateState('not-owned'), ACCOUNT_REQUIRED).phase).toBe('not-owned');
  });

  it('ownership-refused leads every phase to not-owned and keeps the failure [acs-7.2]', () => {
    // WRONG IMPL KILLED: a refusal ignored while hidden (the test-target probe raises nothing); a
    // refusal that clears the failure line.
    for (const phase of GATE_PHASES) {
      for (const failure of PRIOR_FAILURES) {
        const from = gateState(phase, failure);
        expect(stepFrozen(from, OWNERSHIP_REFUSED), `${phase}/${String(failure)}`).toStrictEqual(
          gateState('not-owned', failure),
        );
      }
    }
  });

  it('sign-in-failed keeps the phase, hidden included, and records the reason as the failure [acs-7.1]', () => {
    // WRONG IMPL KILLED: a failed sign-in that raises the gate on an open server; one that drops
    // not-owned to sign-in; the reason not recorded, or recorded case-folded or trimmed.
    for (const phase of GATE_PHASES) {
      for (const failure of PRIOR_FAILURES) {
        for (const reason of ['sign-in-rejected', 'transient-error', ' Odd Reason ']) {
          const from = gateState(phase, failure);
          expect(
            stepFrozen(from, signInFailed(reason)),
            `${phase}/${String(failure)}/${reason}`,
          ).toStrictEqual(gateState(phase, reason));
        }
      }
    }
  });

  it('joined leads every phase to hidden and clears the failure [acs-7.1]', () => {
    // WRONG IMPL KILLED: a joined event that leaves the gate up; a failure that outlives the join
    // and shows on the next gate.
    for (const phase of GATE_PHASES) {
      for (const failure of PRIOR_FAILURES) {
        expect(stepFrozen(gateState(phase, failure), JOINED), `${phase}`).toStrictEqual(
          gateState('hidden', undefined),
        );
      }
    }
  });

  it('every step returns a fresh state object, and the same object only where the table changes nothing [acs-7.1]', () => {
    // WRONG IMPL KILLED: a step that mutates its input (frozen here: a write throws); one that
    // returns the input after changing nothing it should have changed.
    const events: readonly SignInGateEvent[] = [
      ACCOUNT_REQUIRED,
      OWNERSHIP_REFUSED,
      JOINED,
      signInFailed('sign-in-expired'),
    ];
    for (const phase of GATE_PHASES) {
      for (const failure of PRIOR_FAILURES) {
        for (const event of events) {
          const input = Object.freeze(gateState(phase, failure));
          const next = signInGateStep(input, event);
          const want = expectedStep(input, event);
          expect(next, `${phase}/${String(failure)}/${event.kind}`).toStrictEqual(want);
          if (next === input) {
            expect(want, 'the same object only for an unchanged state').toStrictEqual(input);
          }
          expect(Object.keys(next).sort()).toEqual(['failure', 'phase']);
        }
      }
    }
  });

  it('is total over any event sequence and any reason string: it never throws and every fold matches the table [acs-7.1]', () => {
    // WRONG IMPL KILLED: a reason looked up in an object (a prototype name crashes or misreads);
    // a step that throws on an unexpected sequence.
    const eventArb = fc.oneof(
      fc.constant(ACCOUNT_REQUIRED),
      fc.constant(OWNERSHIP_REFUSED),
      fc.constant(JOINED),
      fc.oneof(fc.string(), fc.constantFrom(...UNKNOWN_REASONS)).map(signInFailed),
    );
    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 12 }), (events) => {
        let actual: SignInGateState = SIGN_IN_GATE_INITIAL;
        let model: SignInGateState = gateState('hidden', undefined);
        for (const event of events) {
          actual = signInGateStep(actual, event);
          model = expectedStep(model, event);
        }
        expect(actual).toStrictEqual(model);
        expect(GATE_PHASES).toContain(actual.phase);
      }),
    );
  });
});

describe('the sign-in gate model: buildSignInGateView projects the screen', () => {
  beforeEach(() => {
    setLocale('en');
  });
  afterEach(() => {
    setLocale('en');
  });

  it('projects no view while hidden, with or without a failure [acs-7.1]', () => {
    // WRONG IMPL KILLED: a view for the hidden phase (main.ts would show a gate on an open server).
    expect(buildSignInGateView(gateState('hidden'), GATE_PROVIDER_OFFER)).toBeUndefined();
    expect(
      buildSignInGateView(gateState('hidden', 'sign-in-rejected'), GATE_PROVIDER_OFFER),
    ).toBeUndefined();
  });

  it('projects no view in any phase for a build that offers no sign-in [acs-7.3]', () => {
    // WRONG IMPL KILLED: a gate whose only row starts a sign-in the build cannot do (a local,
    // private or issuer-less build would trap the player).
    for (const phase of GATE_PHASES) {
      for (const failure of PRIOR_FAILURES) {
        expect(
          buildSignInGateView(gateState(phase, failure), NO_OFFER),
          `${phase}/${String(failure)}`,
        ).toBeUndefined();
      }
    }
  });

  it('the sign-in phase shows the sign-in title, the info line, one sign-in row labelled with the provider, and the stays line, all from the en catalog [acs-7.1]', () => {
    // WRONG IMPL KILLED: the store row offered before any refusal; the title of the other phase;
    // the line kind error; a row label without the provider name; a missing stays line.
    const view = buildSignInGateView(gateState('sign-in'), GATE_PROVIDER_OFFER);
    expect(view).toEqual(expectedGateView(EN_CATALOG, 'en', gateState('sign-in'), PROVIDER_NAME));
    expect(view?.rows.map((row) => row.key)).toEqual(['signIn']);
    expect(view?.line.kind).toBe('info');
    expect(view?.rows[0]?.label).toBe(SIGN_IN_LABEL_EN);
  });

  it('the not-owned phase shows the not-owned title, its error line, the sign-in row first and the store row second [acs-7.2]', () => {
    // WRONG IMPL KILLED: the store row first (Enter would open the store, not sign in); no store
    // row; the sign-in row dropped (no way to try another account); the sign-in body kept.
    const view = buildSignInGateView(gateState('not-owned'), GATE_PROVIDER_OFFER);
    expect(view).toEqual(expectedGateView(EN_CATALOG, 'en', gateState('not-owned'), PROVIDER_NAME));
    expect(view?.rows.map((row) => row.key)).toEqual(['signIn', 'store']);
    expect(view?.line).toEqual({
      kind: 'error',
      text: catalogString(EN_CATALOG, 'en', 'claim.gate.notOwned.body'),
    });
    expect(view?.title).not.toBe(catalogString(EN_CATALOG, 'en', 'claim.gate.signIn.title'));
  });

  it('a recorded failure replaces the standing line with its claim.signInFailed line as an error, in both phases, unknown reasons and prototype names reading the fallback [acs-7.1]', () => {
    // WRONG IMPL KILLED: the failure ignored by the gate; a Record[reason] lookup (a prototype
    // name renders a function's text or throws); a failure that changes the title or the rows.
    for (const phase of ['sign-in', 'not-owned'] as const) {
      const plain = buildSignInGateView(gateState(phase), GATE_PROVIDER_OFFER);
      for (const reason of [...KNOWN_FAILURE_LINES.map(([known]) => known), ...UNKNOWN_REASONS]) {
        const view = buildSignInGateView(gateState(phase, reason), GATE_PROVIDER_OFFER);
        expect(view?.line, `${phase}/${JSON.stringify(reason)}`).toEqual({
          kind: 'error',
          text: catalogString(EN_CATALOG, 'en', failureLineKey(reason)),
        });
        expect(view?.title).toBe(plain?.title);
        expect(view?.rows).toEqual(plain?.rows);
        expect(view?.stays).toBe(plain?.stays);
      }
    }
    // The four known reasons read four different lines, none of them the fallback.
    const known = KNOWN_FAILURE_LINES.map(
      ([reason]) =>
        buildSignInGateView(gateState('sign-in', reason), GATE_PROVIDER_OFFER)?.line.text,
    );
    expect(new Set(known).size).toBe(4);
    expect(known).not.toContain(catalogString(EN_CATALOG, 'en', 'claim.signInFailed.fallback'));
  });

  it('the sign-in row label names the offer`s provider exactly, whatever the name [acs-7.1]', () => {
    // WRONG IMPL KILLED: a fixed provider name; a trimmed or lower-cased name.
    for (const name of ['Acme ID', 'Dev Account', ' Spaced ', 'https://auth.example.test/']) {
      const view = buildSignInGateView(gateState('sign-in'), { kind: 'provider', name });
      expect(view?.rows[0]?.label).toBe(
        catalogFunction(EN_CATALOG, 'en', 'claim.signInWithProvider')({ provider: name }),
      );
    }
  });

  it('every gate string is resolved at projection time from the current locale: fr reads the fr catalog and differs from en [acs-7.4]', () => {
    // WRONG IMPL KILLED: strings resolved at module load (frozen in en); a key missing from fr;
    // an fr value left as the English copy.
    const states = [
      gateState('sign-in'),
      gateState('not-owned'),
      gateState('sign-in', 'sign-in-declined'),
      gateState('not-owned', 'toString'),
    ];
    const english = states.map((state) => buildSignInGateView(state, GATE_PROVIDER_OFFER));
    setLocale('fr');
    for (const [i, state] of states.entries()) {
      const french = buildSignInGateView(state, GATE_PROVIDER_OFFER);
      expect(french, `fr ${state.phase}/${String(state.failure)}`).toEqual(
        expectedGateView(FR_CATALOG, 'fr', state, PROVIDER_NAME),
      );
      const en = english[i];
      expect(french?.title).not.toBe(en?.title);
      expect(french?.line.text).not.toBe(en?.line.text);
      expect(french?.stays).not.toBe(en?.stays);
      for (const [j, row] of (french?.rows ?? []).entries()) {
        expect(row.label, `fr row ${row.key}`).not.toBe(en?.rows[j]?.label);
        expect(row.description, `fr row ${row.key}`).not.toBe(en?.rows[j]?.description);
      }
    }
    setLocale('en');
    expect(buildSignInGateView(gateState('sign-in'), GATE_PROVIDER_OFFER)).toEqual(english[0]);
  });
});

/** Each failure the desktop shell's sign-in reports: its reason, its key and its English line. */
const SHELL_FAILURE_LINES: ReadonlyArray<readonly [string, string, string]> = [
  [
    'steam-not-running',
    'claim.signInFailed.steamNotRunning',
    'Steam is not running. Start Steam, then sign in again.',
  ],
  [
    'steam-refused',
    'claim.signInFailed.steamRefused',
    'Steam did not sign you in for this game. Sign in to Steam with the account that owns Monster Realm, then try again in a few minutes.',
  ],
  [
    'steam-unreachable',
    'claim.signInFailed.steamUnreachable',
    'We could not reach the sign-in service. Please try again in a moment.',
  ],
];

describe('the desktop shell`s sign-in: its offer, its row and its failure lines', () => {
  beforeEach(() => {
    setLocale('en');
  });
  afterEach(() => {
    setLocale('en');
  });

  it('[acs-12.1] shellSignInOffer offers Steam, marked as the shell`s', () => {
    expect(shellSignInOffer()).toStrictEqual({ kind: 'provider', name: 'Steam', shell: true });
  });

  it('[acs-12.2] the shell`s sign-in row says it asks Steam again, in English and from the French catalog', () => {
    const description = (): string | undefined =>
      buildSignInGateView(gateState('sign-in'), shellSignInOffer())?.rows[0]?.description;
    expect(description()).toBe('Asks Steam to sign you in again.');
    setLocale('fr');
    expect(description()).toBe(catalogString(FR_CATALOG, 'fr', 'claim.gate.signIn.shellDesc'));
  });

  it('[acs-12.2] apart from that description the shell`s gate is the one any provider named Steam gets', () => {
    const shellDesc = catalogString(EN_CATALOG, 'en', 'claim.gate.signIn.shellDesc');
    for (const phase of ['sign-in', 'not-owned'] as const) {
      for (const failure of PRIOR_FAILURES) {
        const state = gateState(phase, failure);
        const today = expectedGateView(EN_CATALOG, 'en', state, 'Steam');
        const [signInRow, ...others] = today.rows;
        expect(
          buildSignInGateView(state, shellSignInOffer()),
          `${phase}/${String(failure)}`,
        ).toEqual({ ...today, rows: [{ ...signInRow, description: shellDesc }, ...others] });
      }
    }
  });

  it('[acs-12.2] an offer named Steam that is not the shell`s keeps today`s row description', () => {
    const view = buildSignInGateView(gateState('sign-in'), { kind: 'provider', name: 'Steam' });
    expect(view).toEqual(expectedGateView(EN_CATALOG, 'en', gateState('sign-in'), 'Steam'));
  });

  it.each(
    SHELL_FAILURE_LINES,
  )('[acs-12.2] the reason %s reads its own line on the gate, in both phases, and in the claim view', (reason, key, english) => {
    const failed = stateOf({ phase: 'sign-in-failed', signInReason: reason });
    for (const phase of ['sign-in', 'not-owned'] as const) {
      expect(buildSignInGateView(gateState(phase, reason), shellSignInOffer())?.line).toEqual({
        kind: 'error',
        text: english,
      });
    }
    expect(buildClaimViewModel(failed, shellSignInOffer()).body).toBe(english);
    setLocale('fr');
    const french = catalogString(FR_CATALOG, 'fr', key);
    expect(buildSignInGateView(gateState('sign-in', reason), shellSignInOffer())?.line.text).toBe(
      french,
    );
    expect(buildClaimViewModel(failed, shellSignInOffer()).body).toBe(french);
  });
});
