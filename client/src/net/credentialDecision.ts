// net/credentialDecision.ts — the PURE credential decision.
//
// This module is deliberately importless and side-effect free: zero I/O, zero storage,
// zero SDK. It owns its own input alphabet (`RenewalOutcome`) so `oidc.ts` imports the
// type back (type-only) and `connection.ts` calls `decideConnectCredential` inside
// `attemptBuild`'s try. Because `connection.ts` is coverage-excluded (`coverage.exclude` in
// vite.config.ts), this is the ONE place the threshold boundary (`>` vs `>=`) is observable in
// a real behaviour test — see credentialDecision.test.ts (G16).

/**
 * Whether this connection may sign in to an account at all. `'off'` builds no OIDC client: every
 * connection is anonymous and no OIDC request is ever made. `'shell'` builds none either: the
 * desktop shell signs its player in, and each attempt asks the shell for the account token.
 */
export type SignInMode = 'oidc' | 'shell' | 'off';

/**
 * Pure decision: may this credential attempt reach the OIDC client? Only in `'oidc'` mode, and
 * only when the tab was ever signed in to an account on this target (`everAuthenticated`) or this
 * attempt carries the OIDC return leg (`returnLeg`). Any mode other than exactly `'oidc'` is off.
 */
export function mayReachOidc(input: {
  readonly signIn: SignInMode;
  readonly everAuthenticated: boolean;
  readonly returnLeg: boolean;
}): boolean {
  return input.signIn === 'oidc' && (input.everAuthenticated || input.returnLeg);
}

/**
 * The result of `oidc.renewOrExchange()`. `reason` on `exchange-failed` is ALREADY
 * mapped onto a static kebab-case string by `oidc.classifySignInReason` — this module
 * forwards it byte-for-byte and never re-classifies (AUTH-57 / G21).
 */
export type RenewalOutcome =
  | { readonly kind: 'ok'; readonly token: string }
  | { readonly kind: 'no-session' }
  | { readonly kind: 'exchange-failed'; readonly reason: string }
  | { readonly kind: 'transient-error' };

/**
 * The credential `build()` acts on. `retry`, `session-expired` and
 * `auth-service-unreachable` carry NO token — the UI decides "signed in" from the
 * my_account row alone (AUTH-51 / G29), so a terminal state must not smuggle a second
 * source of truth into main.ts.
 */
export type ConnectCredential =
  | { readonly kind: 'anon'; readonly token: string | undefined }
  | { readonly kind: 'account'; readonly token: string }
  | { readonly kind: 'retry' }
  | { readonly kind: 'sign-in-failed'; readonly reason: string }
  | { readonly kind: 'session-expired' }
  | { readonly kind: 'auth-service-unreachable' };

/**
 * How many CONSECUTIVE transient renewal errors a previously-authenticated tab absorbs
 * before it escalates to `auth-service-unreachable` and offers the continue-anonymously
 * affordance. 2, not 1 (one Better-Auth hiccup must not declare the service down), and
 * not large (the tab would retry invisibly forever).
 *
 * Deliberately NOT shared with authToken.ts's AUTH_REJECT_SUPPRESS_THRESHOLD — same value
 * today, independent tuning decision.
 */
export const AUTH_SERVICE_TRANSIENT_THRESHOLD = 2;

/**
 * Pure decision: given a renewal outcome and the tab's history, choose the credential
 * `build()` should act on. Total (never throws), returns a FRESH object, and does not
 * mutate `outcome`. `consecutiveTransientErrors` is already incremented by
 * `resolveCredential` before this call; the escalation is a ratchet (`>=`), not a window.
 */
export function decideConnectCredential(
  outcome: RenewalOutcome,
  everAuthenticated: boolean,
  consecutiveTransientErrors: number,
  anonToken: string | undefined,
): ConnectCredential {
  if (outcome.kind === 'ok') {
    return { kind: 'account', token: outcome.token };
  }
  if (outcome.kind === 'no-session') {
    return everAuthenticated ? { kind: 'session-expired' } : { kind: 'anon', token: anonToken };
  }
  if (outcome.kind === 'exchange-failed') {
    return { kind: 'sign-in-failed', reason: outcome.reason };
  }
  // transient-error
  if (consecutiveTransientErrors < AUTH_SERVICE_TRANSIENT_THRESHOLD) {
    return { kind: 'retry' };
  }
  return everAuthenticated
    ? { kind: 'auth-service-unreachable' }
    : { kind: 'sign-in-failed', reason: 'auth-service-unreachable' };
}

/** What the desktop shell answered an ask for its player's account token, as this module read
 *  it. `none`: this page's server takes no account from the shell. `malformed`: anything that is
 *  not one of the shell's answers. */
export type ShellAccountOutcome =
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'steam-not-running' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed' };

const SHELL_TOKEN_MAX_CHARS = 8192;
const SHELL_TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Read what the shell answered. Total: it never throws, an accessor that throws included, and
 * returns a FRESH object. Only own members are read; a token must be three base64url parts of at
 * most 8192 characters.
 */
export function shellAccountOutcome(answer: unknown): ShellAccountOutcome {
  try {
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
      return { kind: 'malformed' };
    }
    const own = (key: string): unknown =>
      Object.hasOwn(answer, key) ? (answer as Record<string, unknown>)[key] : undefined;
    const kind = own('kind');
    if (kind === 'token') {
      const token = own('token');
      return typeof token === 'string' &&
        token.length <= SHELL_TOKEN_MAX_CHARS &&
        SHELL_TOKEN_SHAPE.test(token)
        ? { kind: 'token', token }
        : { kind: 'malformed' };
    }
    if (
      kind === 'steam-not-running' ||
      kind === 'refused' ||
      kind === 'unavailable' ||
      kind === 'none'
    ) {
      return { kind };
    }
    return { kind: 'malformed' };
  } catch {
    return { kind: 'malformed' };
  }
}

/**
 * Pure decision for a `'shell'` connection: the credential `build()` acts on for what the shell
 * answered. A token connects as the account. Every other answer is a failed sign-in with its own
 * reason, except that an `unavailable` answer is retried until `consecutiveUnavailable` (already
 * counting this one) reaches `AUTH_SERVICE_TRANSIENT_THRESHOLD`. It never answers `anon`,
 * `session-expired` or `auth-service-unreachable`: the shell's player has no anonymous token to
 * fall back on and no browser session to expire.
 */
export function decideShellCredential(
  outcome: ShellAccountOutcome,
  consecutiveUnavailable: number,
): ConnectCredential {
  switch (outcome.kind) {
    case 'token':
      return { kind: 'account', token: outcome.token };
    case 'steam-not-running':
      return { kind: 'sign-in-failed', reason: 'steam-not-running' };
    case 'refused':
      return { kind: 'sign-in-failed', reason: 'steam-refused' };
    case 'unavailable':
      return consecutiveUnavailable < AUTH_SERVICE_TRANSIENT_THRESHOLD
        ? { kind: 'retry' }
        : { kind: 'sign-in-failed', reason: 'steam-unreachable' };
    case 'none':
      return { kind: 'sign-in-failed', reason: 'sign-in-off' };
    default:
      return { kind: 'sign-in-failed', reason: 'transient-error' };
  }
}
