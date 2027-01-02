// The account screens: the session terminal, the claim prompt and Profile's three sections (Name,
// Account and Privacy), with the export transport's client end and the frame loop's privacy step.
// Only this module assigns their state. main.ts registers the two batch listeners
// (`recomputeExportAssembly`, then `repaintOwnName`), mounts the views, calls the drivers from the
// view handlers and the `connect` callbacks, and writes the rest through the owner functions at
// the end of the file; `shell/input.ts` reads the session terminal's model for the pad's terminal
// phase and opens Profile from its accelerator; `shell/commands.ts` calls the drivers from the
// commands. Its module scope builds the sign-in offer and the Profile frame's open registration;
// it registers nothing and writes nothing to the document.

import { claimCode } from '../net/claimCode';
import { saveFile } from '../platform/handoff';
import {
  buildClaimViewModel,
  CLAIM_INITIAL,
  type ClaimEvent,
  type ClaimModelState,
  claimStep,
  shellSignInOffer,
  signInOffer,
} from '../ui/claimModel';
import { assembleExportBundle, type ExportAssembly } from '../ui/exportAssembly';
import { t as i18nT, tf } from '../ui/i18n/resolver';
import {
  buildPrivacyViewModel,
  exportBundleFilename,
  privacyBannerLabel,
} from '../ui/privacyBanner';
import {
  type DeletionCountdown,
  deriveDeletionCountdown,
  PRIVACY_INITIAL,
  type PrivacyEvent,
  type PrivacyModelState,
  type PrivacyRequest,
  privacyStep,
} from '../ui/privacyModel';
import { buildRenameViewModel, type RenameViewModel } from '../ui/renameModel';
import type { ProfileSection } from '../ui/screens/profileScreen';
import {
  buildSessionViewModel,
  SESSION_INITIAL,
  type SessionEvent,
  type SessionModelState,
  sessionStep,
} from '../ui/sessionModel';
import { reduceErrorMessage } from '../ui/statusModel';
import { DB, DELETION_GRACE_MS_DEFAULT, OIDC_ISSUER, SIGN_IN_MODE, URI } from './config';
import { announceNow, reportError } from './feedback';
import { frameOpenOf, openFrame } from './frames';
import { conn, identity, store } from './session';
import { claimView, privacyView, profileView, renameView, sessionView } from './views';

// The Account section's Sign In offer takes the same issuer `connect` gets (shell/config.ts);
// where the desktop shell signs its player in, the offer is the shell's.
export const SIGN_IN_OFFER =
  SIGN_IN_MODE === 'shell'
    ? shellSignInOffer()
    : signInOffer(
        OIDC_ISSUER,
        (import.meta.env.VITE_MR_OIDC_PROVIDER_NAME as string | undefined) ?? '',
      );

// The pure model states behind Profile's Account section and the session-lifecycle overlay.
let claimModelState: ClaimModelState = CLAIM_INITIAL;
export let sessionModelState: SessionModelState = SESSION_INITIAL;

// --- claim / session model drivers ------------------------------
function renderSession(): void {
  sessionView?.render(buildSessionViewModel(sessionModelState));
}

export function applySession(event: SessionEvent): void {
  const step = sessionStep(sessionModelState, event);
  sessionModelState = step.next;
  if (step.effect === 'continue-anonymously') conn?.continueAnonymously();
  if (step.effect === 'retry-connect') conn?.reconnectNow();
  renderSession();
}

/** Paint the Account section from the claim model. A claim phase that wants the screen, with
 *  Profile closed, is the auto-open: Profile opens on Account (the reconnect-driven claim flow has
 *  no other way to show itself). With Profile open it only paints: a claim event never pulls the
 *  player out of the section they are in. */
export function renderClaim(): void {
  const vm = buildClaimViewModel(claimModelState, SIGN_IN_OFFER);
  if (vm.visible && profileView?.visible === false) showProfile('account');
  else claimView?.render(vm);
}

export function applyClaim(event: ClaimEvent): void {
  const step = claimStep(claimModelState, event);
  claimModelState = step.next;
  // The AUTHORITATIVE claim-code veto is decideJoin's (net/joinGate.ts); here we only mirror
  // the local storage effect so a declined / dead code stops vetoing the next connection's join.
  if (step.effect === 'delete-code-and-permit-join') claimCode.clear(globalThis, URI, DB);
  if (step.effect === 'join') conn?.join();
  renderClaim();
}

// --- the privacy surface ------------------------------------
// Decisions live in ui/privacyModel.ts (rules) and ui/privacyBanner.ts (copy); this block only
// dispatches and paints.
let privacyModelState: PrivacyModelState = PRIVACY_INITIAL;
// The last countdown fed to the model. `account-changed` writes `inFlight: 'none'`, so pumping it
// every frame would give the double-submit guard a ~16ms life (A2-D9).
let lastPrivacyCountdown: DeletionCountdown | undefined;
// The countdown as of THIS frame. The model is pumped only on a permission/phase change (A2-D9),
// but the surface's status line FORMATS `remainingMs` — so rendering from the model's stored
// countdown would freeze the deadline at the value the last phase change left behind, i.e. for the
// whole grace window, while the HUD banner beside it ticks. Two contradictory deletion deadlines
// from one derivation is the worst outcome available on a compliance surface. Written every frame,
// read only at render: no model write, so `inFlight` is untouched.
let livePrivacyCountdown: DeletionCountdown | undefined;
// The last status line painted, so the per-frame render is a no-op until the label actually moves.
let lastPrivacyStatusLabel: string | undefined;

function renderPrivacy(): void {
  const vm = buildPrivacyViewModel(
    livePrivacyCountdown === undefined
      ? privacyModelState
      : { ...privacyModelState, countdown: livePrivacyCountdown },
    exportAssembly,
  );
  lastPrivacyStatusLabel = vm.statusLabel;
  privacyView?.render(vm);
}

// --- the export transport's client end -----------------------
// The assembly of the moment, or `undefined` when none has been computed for this identity yet.
// It holds the whole artifact, so it is module state rather than store state — which is exactly
// why `onReconnect` has to clear it explicitly (A3-D9): `store.reset()` cannot reach it, and a
// rebuild can mint a NEW identity.
let exportAssembly: ExportAssembly | undefined;

// A3-D2: the SOLE `assembleExportBundle(` call site, on the arrival edge. `onBatchApplied` fires
// once per coalesced transaction burst; the frame fires ~60x/s forever, and the rAF repaint gate
// is keyed on `statusLabel` alone (which export state does not move), so this listener is the
// SOLE owner of this part of the surface.
//
// A3-D10: the recompute is OUTSIDE the visibility guard. A burst arriving while the overlay is
// closed must still be picked up — the Profile open renders from current state, so the offer is
// there on open. Only the REPAINT is conditional.
export function recomputeExportAssembly(): void {
  const before = exportAssembly;
  // Both owner filters run: the store's client-side one and the assembler's own
  // filter-first rule. Neither is redundant — the second decides which bytes reach the file.
  const after = assembleExportBundle(store.ownExportChunks(identity), identity);
  exportAssembly = after;
  // An export becoming ready is said once. The server writes every chunk in one transaction, so
  // the edge is usually `none` → `complete` in one batch; an older complete request replaced by a
  // newer one is a new edge too. The first assembly since boot or since a reconnect (`before`
  // undefined) is the snapshot replaying chunks the player already had, and stays silent.
  if (
    before !== undefined &&
    after.status === 'complete' &&
    !(before.status === 'complete' && before.requestId === after.requestId)
  ) {
    announceNow(tf('privacy.export.complete', { received: after.receivedChunks }));
  }
  if (privacyView?.visible) renderPrivacy();
}

// Offered behind a gesture, never auto-downloaded — chunks re-arrive on every applied
// snapshot, so an automatic save would re-fire on each reconnect, and browsers block non-gesture
// downloads outright.
export function downloadExportBundle(): void {
  const artifact = exportAssembly?.artifact;
  // Defense in depth behind `vm.downloadEnabled`: the control is painted disabled in every other
  // state, but a truncated personal-data file must be unreachable by ANY route, not merely by
  // the one the UI offers.
  if (exportAssembly?.status !== 'complete' || artifact === undefined) return;
  saveFile(
    {
      name: exportBundleFilename(exportAssembly.requestId, Date.now()),
      mimeType: 'application/json',
      text: artifact,
    },
    () => {
      // A static string, unlike the bug bundle's fallback, which logs its payload: that is safe
      // only because the bug bundle is a no-PII allowlist by construction. The artifact here is
      // the player's entire personal-data export, and logging it would retain it in the devtools
      // buffer for the page's life and, through reportError, put it on screen and into the ring
      // the F9 bundle embeds.
      console.error('[data-export] download blocked');
      reportError('download-blocked', i18nT('chrome.status.exportBlocked'));
    },
  );
}

export function applyPrivacy(event: PrivacyEvent): void {
  const step = privacyStep(privacyModelState, event);
  privacyModelState = step.next;
  switch (step.effect) {
    case 'none':
      break;
    case 'call-delete-account':
      sendPrivacy('delete-account', 'delete', () => conn?.live()?.reducers.deleteAccount({}));
      break;
    case 'call-cancel-account-deletion':
      sendPrivacy('cancel-account-deletion', 'cancel', () =>
        conn?.live()?.reducers.cancelAccountDeletion({}),
      );
      break;
    case 'call-request-data-export':
      sendPrivacy('request-data-export', 'export', () =>
        conn?.live()?.reducers.requestDataExport({}),
      );
      break;
    case 'call-unbind-world-account':
      // Through the connection: once the world has answered, it raises the gate and joins nothing.
      sendPrivacy('unbind-world-account', 'unbind', () => conn?.unbindWorldAccount());
      break;
  }
  renderPrivacy();
}

/** Whether this world holds an account row of the player's identity: what the Privacy section's
 *  "Remove me from this world" needs. */
export function noteWorldLink(held: boolean): void {
  applyPrivacy({ kind: 'world-link-changed', held });
}

// Like sendGuarded, but the rejection is routed BACK INTO THE MODEL as well as to the error ring:
// `privacyModel.ts` keys PRV1-4's terminal notice on the message text, and reduceErrorMessage
// composes exactly the `${where}: ${message}` shape its `endsWith` guard expects.
function sendPrivacy(
  where: string,
  which: Exclude<PrivacyRequest, 'none'>,
  call: () => Promise<void> | undefined,
): void {
  call()?.then(
    () => applyPrivacy({ kind: 'request-succeeded', which }),
    (err: unknown) => {
      const message = reduceErrorMessage(err, where);
      reportError('world-send-rejected', message);
      applyPrivacy({ kind: 'request-failed', which, message });
    },
  );
}

// --- the Profile screen ---------------------------
// ONE frame over the Name, Account and Privacy sections. `showProfile` is its single
// build-and-show body; `openProfile` is the player's open (the menu leaf, N, C).

/** The Profile frame's open registration. */
const profileOpen = frameOpenOf(() => profileView);

/** Show Profile on `section`, its frame pushed first. Each section is painted from its
 *  model before the frame shows; the claim section is painted directly, never through
 *  `renderClaim`, whose auto-open would re-enter this. On a frame already open only the claim and
 *  privacy sections repaint: the name field keeps the draft being typed. */
function showProfile(section: ProfileSection): void {
  openFrame('profileView', profileOpen, () => {
    if (profileView?.visible === false) renameView?.render(ownNameModel());
    claimView?.render(buildClaimViewModel(claimModelState, SIGN_IN_OFFER));
    renderPrivacy();
    profileView?.show(section);
  });
}

/** The Name section's model from the player's own row: its name and tag (no row: no name, no
 *  tag), with an empty draft. */
function ownNameModel(): RenameViewModel {
  const own = store.player(identity);
  return buildRenameViewModel(own?.name ?? '', own?.discriminator ?? 0, '');
}

// While Profile is open, a batch repaints the Name section's current name and tag (a rename's row
// arriving), never the draft or Save.
export function repaintOwnName(): void {
  if (profileView?.visible === true) renameView?.renderCurrentName(ownNameModel());
}

/** The player's open. An open on Account, or the first open of the session, puts the claim model
 *  on its prompt so the section offers its actions; an open on another section leaves a claim in
 *  progress as it is. The model is stepped WITHOUT a paint: a paint here would auto-open on
 *  Account before the section asked for.
 *  AUTH-51: "signed in" is store.ownAccount(identity) !== undefined — the row the SERVER wrote —
 *  never a storage marker or the credential kind. */
export function openProfile(section: ProfileSection): void {
  if (section === 'account' || claimModelState.phase === 'hidden') {
    claimModelState = claimStep(claimModelState, {
      kind: 'claim-ui-opened',
      nudgeAlreadySeen: claimCode.hasSeenFirstRunNudge(globalThis, URI, DB),
    }).next;
    claimCode.markFirstRunNudgeSeen(globalThis, URI, DB);
  }
  showProfile(section);
}

// --- the owner functions main.ts calls ------------------------------

/** The claim view's dismissed handler: every close cancels an armed decline, stepped and painted
 *  directly (`applyClaim`'s paint would re-open the screen that is closing). */
export function cancelArmedDecline(): void {
  if (!claimModelState.confirmPending) return;
  claimModelState = claimStep(claimModelState, { kind: 'decline-cancelled' }).next;
  claimView?.render(buildClaimViewModel(claimModelState, SIGN_IN_OFFER));
}

/** `onReconnect`'s reset of the export: the previous identity's personal-data export is never
 *  downloadable by the next one. */
export function dropExportAssembly(): void {
  exportAssembly = undefined;
}

/** `onReconnect`'s reset of the countdown memo: the next privacy step re-pumps `account-changed`,
 *  which clears an in-flight lock a dropped link left held. */
export function forgetPrivacyCountdown(): void {
  lastPrivacyCountdown = undefined;
}

/** What the privacy step paints that belongs to `main()`: the countdown banner. */
interface PrivacyStepPaint {
  readonly renderPrivacyCountdown: (label: string | null) => void;
}

/** The frame loop's privacy step: one derivation of the deletion countdown, the banner, the open
 *  Privacy section's status line, and the model pumped only when the phase or a permission
 *  changes, with the account's entry into deletion grace announced once. */
export function pumpPrivacyCountdown({ renderPrivacyCountdown }: PrivacyStepPaint): void {
  const privacyAccount = store.ownAccount(identity);
  // ONE derivation per frame, reused by the banner AND the privacy surface — a second call site
  // would be a second seam for the same fact.
  const privacyCountdown = deriveDeletionCountdown({
    status: privacyAccount?.status,
    deletionRequestedAtMs: privacyAccount?.deletionRequestedAtMs,
    terminalAtMs: privacyAccount?.terminalAtMs,
    // Wall clock, and INTEGRAL by construction: `performance.now()` is ms since navigation
    // (every deadline would read millennia away) and a fractional argument makes `BigInt`
    // throw, in a block that sits above the render path.
    nowMs: BigInt(Math.trunc(Date.now())),
    graceMs: DELETION_GRACE_MS_DEFAULT,
  });
  renderPrivacyCountdown(privacyBannerLabel(privacyCountdown));
  // The OVERLAY's status line formats `remainingMs` too, so it must be repainted from
  // the live countdown or it freezes at the value the last phase change left behind. A RENDER,
  // never a model write. Memoized on the label so a still countdown costs nothing.
  livePrivacyCountdown = privacyCountdown;
  if (privacyView?.visible) {
    const nextLabel = buildPrivacyViewModel({
      ...privacyModelState,
      countdown: privacyCountdown,
    }).statusLabel;
    if (nextLabel !== lastPrivacyStatusLabel) renderPrivacy();
  }
  // CHANGE-DETECTED, never per frame. `account-changed` clears `inFlight`, and
  // that is the only double-submit guard. `remainingMs` moves every frame, so the comparison
  // deliberately ignores it — the model reads permissions and the phase, never the number.
  if (
    lastPrivacyCountdown === undefined ||
    lastPrivacyCountdown.phase !== privacyCountdown.phase ||
    lastPrivacyCountdown.cancelPermitted !== privacyCountdown.cancelPermitted ||
    lastPrivacyCountdown.cancelPermanentlyRejected !== privacyCountdown.cancelPermanentlyRejected ||
    lastPrivacyCountdown.deletePermitted !== privacyCountdown.deletePermitted ||
    lastPrivacyCountdown.exportPermitted !== privacyCountdown.exportPermitted
  ) {
    // The account entering deletion grace — this session's request or another's — is said
    // once, with the deadline the banner shows. A boot or reconnect into an existing grace
    // reads (no memo or `unknown`) → `grace` here and stays silent.
    if (lastPrivacyCountdown?.phase === 'active' && privacyCountdown.phase === 'grace') {
      const graceSaid = privacyBannerLabel(privacyCountdown);
      if (graceSaid !== null) announceNow(graceSaid);
    }
    lastPrivacyCountdown = privacyCountdown;
    applyPrivacy({ kind: 'account-changed', countdown: privacyCountdown });
  }
}
