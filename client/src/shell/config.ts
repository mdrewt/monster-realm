// shell/config — the values fixed for the session: the connection target, the dev-log sinks,
// the sign-in constants, the game-core constants and the wasm-ready mark. Module scope only
// resolves and reads constants: it writes nothing to the document, registers nothing and reads
// no locale.

// client-wasm (built `wasm-pack build client-wasm --target bundler`; resolved by
// vite-plugin-wasm, awaited at module top level — see vite.config.ts / server.fs.allow).
import {
  content_version,
  deletion_grace_ms_default,
  party_size,
  party_slot_none,
  protocol_version,
  step_ms,
  too_early_ms,
  turn_ms,
} from '../../../client-wasm/pkg/client_wasm.js';
import { resolveConnectionConfig } from '../net/connectionConfig';
import type { SignInMode } from '../net/credentialDecision';
import { makeFateLogger, makeSendLogger, resolveDevLogLevel } from '../net/devLog';
import { readShellDocument } from '../net/shellDocument';
import { readShellHost } from '../platform/shellHost';

// The SpacetimeDB target comes from the shell document, which the page's host sets on
// `globalThis` ahead of the client module (`net/shellDocument.ts`); nothing here is fixed at
// build time. It is resolved at MODULE scope (eagerly, at import) so a missing or refused
// document fails loud here, ahead of any connect() call. Kept at module scope on purpose:
// inside main() a try/catch could swallow the throw.
export const {
  uri: URI,
  db: DB,
  kind: TARGET_KIND,
  fingerprint: WORLD_FINGERPRINT,
  telemetry: TELEMETRY_OPTED_IN,
  desktop: DESKTOP_SHELL,
} = resolveConnectionConfig(readShellDocument(globalThis), import.meta.env.DEV);
// dev-observability: resolve VITE_MR_DEVLOG at MODULE scope too, for the same
// F-3 reason — the resolver RETHROWS in dev, and a throw from inside main() could be
// swallowed by a try/catch there. Asymmetric on purpose (inverted vs the other resolvers): dev rethrows,
// prod degrades to 'off' with one console.error, because this line runs BEFORE main.ts registers
// its window.onerror / unhandledrejection listeners. `sendLogger` is undefined at level
// 'off', which is what keeps wrapReducerLogging strict identity in the default prod build.
// console.log, NOT console.debug (Chrome hides debug behind the Verbose level).
export const DEV_LOG_LEVEL = resolveDevLogLevel(
  import.meta.env.VITE_MR_DEVLOG as string | undefined,
  import.meta.env.DEV,
  (m) => console.error(m),
);
export const sendLogger = makeSendLogger(DEV_LOG_LEVEL, (line) => console.log(line));
// The INBOUND fate line, same level/sink/undefined-at-'off' discipline as
// sendLogger. CONSOLE-ONLY — a ring push smuggled into this sink would ship reducer args
// (player free text) into the shared F9 bundle.
export const fateLogger = makeFateLogger(DEV_LOG_LEVEL, (line) => console.log(line));

// The build's OIDC issuer and client id go only to a server we operate. A single-player world
// (`local`) or a friends server (`private`) gets both empty, as a build that sets no issuer does.
// OIDC_ISSUER is the one read of the issuer: `connect` and the Account section's Sign In offer
// both take it, so the control shows exactly where the OIDC flow holds an issuer.
export const OPERATED_BY_US = TARGET_KIND === 'official' || TARGET_KIND === 'test';
export const OIDC_ISSUER = OPERATED_BY_US
  ? ((import.meta.env.VITE_MR_OIDC_ISSUER as string | undefined) ?? '')
  : '';
// The desktop shell signs its own player in to the official server: its bridge's `accountToken`
// verb, kept only for an official page running in the shell. Every other page has none, whatever
// its bridge holds.
export const SHELL_ACCOUNT: (() => unknown) | undefined =
  DESKTOP_SHELL && TARGET_KIND === 'official' ? readShellHost(globalThis).accountToken : undefined;
// Sign-in goes through the shell where it offers its account. Otherwise it is on only where
// OIDC_ISSUER holds an issuer: a server we operate whose build names one. Off, `connect` builds no
// OIDC client and sends no account token: the one sign-in a page can still make is for a world's
// ticket (`WORLD_ACCESS` in main.ts), and its token never reaches `connect`.
export const SIGN_IN_MODE: SignInMode =
  SHELL_ACCOUNT !== undefined ? 'shell' : OIDC_ISSUER === '' ? 'off' : 'oidc';
// The official server admits no player without an account, so a build that can sign in sends it no
// join before one connects, and neither does a desktop page, which has no anonymous play there
// even when it has no way to sign in. A `test` server may be open: there the connection learns
// the same from the first join the server refuses (net/connection.ts `accountRequired`).
export const ACCOUNT_REQUIRED =
  TARGET_KIND === 'official' && (DESKTOP_SHELL || SIGN_IN_MODE !== 'off');

export const ZONE_ID = 0;

// Content is single-sourced from game-core via the wasm exports (never duplicated).
export const STEP_MS = step_ms();
// A turn in place lasts TURN_MS; the server refuses a move whose slot would start more than
// TOO_EARLY_MS after its present.
export const TURN_MS = turn_ms();
export const TOO_EARLY_MS = too_early_ms();
/** The cadence sender holds a step onto a warp tile back while it estimates the step's slot
 *  would start more than this long after the server accepts it (ms). */
export const EFFECT_SEND_LEAD_MS = 100;
export const PARTY_SIZE = party_size();
export const PARTY_SLOT_NONE = party_slot_none();
// The deletion grace window, read ONCE per session — it is a build constant, and
// re-reading it per frame would cross the wasm boundary ~60x/s for a value that cannot change.
export const DELETION_GRACE_MS_DEFAULT = deletion_grace_ms_default();
// The protocol this build speaks. `connect` checks it against the server's `module_info` row.
export const PROTOCOL_VERSION = protocol_version();
// The content this build carries. `connect` checks it against the server's `config` row.
export const CONTENT_VERSION = content_version();

// wasm-ready mark — the wasm import above is top-level-awaited, so the exports are
// callable here (the metric's definition: ms from timeOrigin), captured once per session.
export const WASM_READY_MS = performance.now();
