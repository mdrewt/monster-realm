// shell/config — the values fixed for the session: the connection target, the dev-log sinks,
// the sign-in constants, the game-core constants and the wasm-ready mark. Module scope only
// resolves and reads constants: it writes nothing to the document, registers nothing and reads
// no locale.

// client-wasm (built `wasm-pack build client-wasm --target bundler`; resolved by
// vite-plugin-wasm, awaited at module top level — see vite.config.ts / server.fs.allow).
import {
  content_version,
  deletion_grace_ms_default,
  move_queue_cap,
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

/** How remotes are played back: on the per-character adaptive delay ('adaptive', the default),
 *  or on the one server clock fed by write stamps ('clock'). The watcher flag
 *  (`render/config.ts`, `REMOTE_WATCHER`) draws on that clock whatever this says. */
export type RemotePlayback = 'clock' | 'adaptive';

/** VITE_MR_REMOTE_PLAYBACK: unset or empty is 'adaptive'; any value but 'clock' or 'adaptive'
 *  throws in a dev build and, in a production build, is reported through `warn` and played back
 *  as 'adaptive'. */
export function resolveRemotePlayback(
  raw: string | undefined,
  isDev: boolean,
  warn: (msg: string) => void,
): RemotePlayback {
  if (raw === undefined || raw === '' || raw === 'adaptive') return 'adaptive';
  if (raw === 'clock') return 'clock';
  const msg = `VITE_MR_REMOTE_PLAYBACK=${JSON.stringify(raw)} is neither 'clock' nor 'adaptive'`;
  if (isDev) throw new Error(msg);
  warn(`${msg} — remotes play back on the adaptive delay`);
  return 'adaptive';
}
// Module scope, for the DEV_LOG_LEVEL reason above.
export const REMOTE_PLAYBACK = resolveRemotePlayback(
  import.meta.env.VITE_MR_REMOTE_PLAYBACK as string | undefined,
  import.meta.env.DEV,
  (m) => console.error(m),
);

/** How the own character's movement inputs are sent: one step per acknowledgement on the own
 *  row ('ack'), or a held walk's steps at the end of the own predicted slide ('cadence', the
 *  default). */
export type MoveSender = 'cadence' | 'ack';

/** VITE_MR_MOVE_SENDER: unset, empty or 'cadence' sends a held walk's steps at the end of the
 *  own slide, for a server built with `game_core::MOVE_APPLY = Accept`; 'ack' is the ack-paced
 *  sender, made for a server built with `MOVE_APPLY = Tick`: against the `Accept` server the
 *  module ships, the server dates many of its moves more than a step ahead. Any other value throws
 *  in a dev build and, in a production build, is reported through `warn` and read as
 *  'cadence'. */
export function resolveMoveSender(
  raw: string | undefined,
  isDev: boolean,
  warn: (msg: string) => void,
): MoveSender {
  if (raw === undefined || raw === '' || raw === 'cadence') return 'cadence';
  if (raw === 'ack') return 'ack';
  const msg = `VITE_MR_MOVE_SENDER=${JSON.stringify(raw)} is neither 'cadence' nor 'ack'`;
  if (isDev) throw new Error(msg);
  warn(`${msg} — held steps are sent at the end of the own slide`);
  return 'cadence';
}
// Module scope, for the DEV_LOG_LEVEL reason above.
export const MOVE_SENDER = resolveMoveSender(
  import.meta.env.VITE_MR_MOVE_SENDER as string | undefined,
  import.meta.env.DEV,
  (m) => console.error(m),
);

// The build's OIDC issuer and client id go only to a server we operate. A single-player world
// (`local`) or a friends server (`private`) gets both empty, as a build that sets no issuer does.
// OIDC_ISSUER is the one read of the issuer: `connect` and the Account section's Sign In offer
// both take it, so the control shows exactly where the OIDC flow holds an issuer.
export const OPERATED_BY_US = TARGET_KIND === 'official' || TARGET_KIND === 'test';
export const OIDC_ISSUER = OPERATED_BY_US
  ? ((import.meta.env.VITE_MR_OIDC_ISSUER as string | undefined) ?? '')
  : '';
// Sign-in is on only where OIDC_ISSUER holds an issuer: a server we operate whose build names one.
// Off, `connect` builds no OIDC client and sends no account token: the one sign-in a page can
// still make is for a world's ticket (`WORLD_ACCESS` in main.ts), and its token never reaches
// `connect`.
export const SIGN_IN_MODE: SignInMode = OIDC_ISSUER === '' ? 'off' : 'oidc';
// The official server admits no player without an account, so a build that can sign in sends it no
// join before one connects. A `test` server may be open: there the connection learns the same
// from the first join the server refuses (net/connection.ts `accountRequired`).
export const ACCOUNT_REQUIRED = TARGET_KIND === 'official' && SIGN_IN_MODE === 'oidc';

export const ZONE_ID = 0;

// Content is single-sourced from game-core via the wasm exports (never duplicated).
export const STEP_MS = step_ms();
export const QUEUE_CAP = move_queue_cap();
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
