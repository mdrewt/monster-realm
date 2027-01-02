// monster-realm client — the integrated loop (M5a, folds in the M4c app wiring).
//
// Binds the tested pure cores into the live one-way flow:
//   server --(SDK rows)--> connection adapter --> AuthoritativeStore  (truth in)
//   input  --> DatedPredictor (predict via the SAME wasm rule) + send intent reducers
//   batch-applied --> DatedPredictor.reconcile (against a coherent snapshot)
//   rAF    --> DatedPredictor.drain --> WorldRenderer.render (own=predicted, remote=auth)
//
// The own character renders from its self-owned slide clock (fractional sub-tile)
// and each remote from its watcher on the server clock, via RenderResolver.
// A DEV `window.__game()` snapshot lets the M5 two-window e2e
// assert on STATE (predicted vs authoritative tiles, presence, the zone map), never
// pixels.

// A page load that came back from the account service carries a code in its address. entry.ts has
// evaluated net/bindTicket.ts, which takes it off, before it asks for this file.
import { createBindTicketSource, PAGE_BIND_RETURN, pageIsWorld } from './net/bindTicket';

// client-wasm (built `wasm-pack build client-wasm --target bundler`; resolved by
// vite-plugin-wasm, awaited at module top level — see vite.config.ts / server.fs.allow). Imported
// here, ahead of the rest of the graph, for that await: the instantiation starts before that
// graph evaluates, and the wasm-ready mark (`shell/config.ts`) is taken once it settles.
import '../../client-wasm/pkg/client_wasm.js';
import { browserStorage } from './input/bindingStore';
import { PointerSource } from './input/pointerSource';
import { BUILD_INFO, formatBuildStamp } from './net/buildInfo';
import { connect } from './net/connection';
import { createOidcClient } from './net/oidc';
import type { ProtocolMismatch } from './net/protocolCheck';
import { type DoorGiven, knockAt, pageDoorPost } from './net/worldDoor';
import {
  createIdTokenTicketSource,
  createShellTicketSource,
  worldNameFor,
} from './net/worldTicket';
import { resolveTelemetryConfig } from './observability/config';
import { loadOtelSdk, startClientTelemetry } from './observability/telemetry';
import { readShellHost } from './platform/shellHost';
import { installResizeHandler } from './render/resizeWiring';
import { WorldRenderer } from './render/world';
import {
  applyClaim,
  applyPrivacy,
  applySession,
  cancelArmedDecline,
  downloadExportBundle,
  dropExportAssembly,
  forgetPrivacyCountdown,
  noteWorldLink,
  pumpPrivacyCountdown,
  recomputeExportAssembly,
  renderClaim,
  repaintOwnName,
} from './shell/account';
import {
  deployPanel,
  feedServerClock,
  installBattlePort,
  installIntroHold,
  mountBattleFrame,
  pumpClock,
  pumpStillThere,
  refreshBattle,
  resetBattleFrame,
  resultsAwaitDrain,
  resultsPanel,
  serverClock,
  tacticsBattle,
} from './shell/battleFrame';
import { installCommandPort } from './shell/commandPort';
import { applyStack, clearCareInFlight, dispatch } from './shell/commands';
import {
  ACCOUNT_REQUIRED,
  CONTENT_VERSION,
  DB,
  DESKTOP_SHELL,
  OIDC_ISSUER,
  OPERATED_BY_US,
  PARTY_SLOT_NONE,
  PROTOCOL_VERSION,
  SHELL_ACCOUNT,
  SIGN_IN_MODE,
  sendLogger,
  TARGET_KIND,
  TELEMETRY_OPTED_IN,
  URI,
  WASM_READY_MS,
  WORLD_FINGERPRINT,
} from './shell/config';
import { mrPvpHook, mrTacticsHook, mrTradeHook, snapshot } from './shell/devHooks';
import {
  announceNow,
  eventRing,
  installHintHost,
  mountFeedback,
  pumpAnnouncements,
  pushError,
  reportError,
  reportPaintError,
  resetFeedbackSinks,
  resetStatusNotice,
  route,
  tickToast,
} from './shell/feedback';
import {
  clearOutcomeEdge,
  closeLeftFocusAdrift,
  contextStack,
  focusAdrift,
  menuPlace,
  pumpCareReadiness,
  reconcileStack,
  screenHost,
  sweepForReconnect,
  syncStack,
  takeResultsAutoContinue,
  topOverlay,
  worldBaseLive,
} from './shell/frames';
import {
  applyRouterEffect,
  cancelControlsCapture,
  controlsCapture,
  handleKeyDown,
  handleKeyUp,
  mountPointerSource,
  mountWorldCanvas,
  mountWorldPrompt,
  padWindowFocused,
  pointerPress,
  pointerTop,
  pollPad,
  routeCtx,
  worldCanvasEl,
} from './shell/input';
import {
  applyTables,
  bindings,
  inputRouter,
  installPadFaultSink,
  keycap,
  lastSource,
  noteInputSource,
  padBindings,
  resetAllBindings,
} from './shell/inputState';
import {
  closeRowLabel,
  countInteractBatch,
  facedChip,
  hintChips,
  interactChipText,
  interactKeycap,
  interactName,
  interactVerb,
  requestRowLabel,
  sizeRowLabel,
} from './shell/interact';
import {
  applySignInGate,
  applyWorldGate,
  followRequestBadge,
  handleMenuPointer,
  installMenuHost,
  lowerGateOnJoin,
  renderMenu,
  showSignInGate,
  signInGateView,
  standHostNotice,
} from './shell/menu';
import {
  adoptRenderer,
  adoptTelemetry,
  introHeld,
  noteRejoinHydrated,
  rawMap,
  reconcileFromStore,
  releaseOnFocusLoss,
  renderer,
  resetPredictionState,
  resetSenderForReconnect,
  revealWorldAfterScopeEdge,
  stepWorldFrame,
  switchZone,
  telemetry,
  zoneWarps,
} from './shell/movement';
import {
  announcedRequests,
  answeredRequests,
  forgetRequests,
  livePending,
  markAnnounced,
  noticeInput,
  requestLine,
} from './shell/notices';
import { askForKeyboard, padKeyboard } from './shell/padTyping';
import { screenCtx, unbindForReconnect } from './shell/screenContext';
import {
  acknowledgeQuest,
  closeTradeEditor,
  followTradeSessions,
  paintDialogue,
  paintEvolutionNotice,
  refreshBox,
  refreshChallenges,
  refreshHeal,
  refreshLeaderboard,
  refreshQuestLog,
  refreshRaising,
  refreshShop,
  resetQuestAck,
  resetTradeSessionState,
  stepShopOpen,
  toastControls,
} from './shell/screens';
import {
  adoptConnection,
  adoptIdentity,
  armEmitReseed,
  clearHydration,
  conn,
  identity,
  markReady,
  noteHydrated,
  sendGuarded,
  sessionGateBlocks,
  stepBattleEmit,
  stepRankedEmit,
  store,
} from './shell/session';
import {
  controlsView,
  evolutionNoticeBanner,
  evolutionView,
  hintBarView,
  leaderboardView,
  mountViews,
  profileView,
  pvpView,
  raisingView,
  shopView,
  tradeSessionView,
  tradeView,
} from './shell/views';
import { challengeLayout, sheetLayout } from './ui/actionSheetModel';
import type { ClaimViewHandlers } from './ui/claimView';
import { closeContextSheet, createContextSheet, renderContextSheet } from './ui/contextSheet';
import { clearAccel, clearPadAccel } from './ui/controlsModel';
import type { ControlsViewHandlers } from './ui/controlsView';
import { applyTextStep, loadTextStep, saveTextStep } from './ui/displayPrefs';
import { ErrorOverlayView } from './ui/errorOverlayView';
import { normalizeError } from './ui/errorRing';
import { makeConnect, makeDisconnect } from './ui/eventRing';
import { EvolutionNoticeBanner, isBenignAckRejection } from './ui/evolutionNotice';
import { HintBarView } from './ui/hintBar';
import { hintBar } from './ui/hintBarModel';
import { hostNoticeDue, markHostNoticeSeen } from './ui/hostNoticeModel';
import { isRtl, negotiateLocale } from './ui/i18n/locale';
import { CATALOGS, t as i18nT, setLocale, tf } from './ui/i18n/resolver';
import type { InteractChip } from './ui/interactModel';
import {
  buildNotices,
  dismissKeys,
  pendingRequests,
  type RequestNotice,
  requestSheetLayout,
} from './ui/noticeModel';
import type { PrivacyViewHandlers } from './ui/privacyView';
import type { SessionViewHandlers } from './ui/sessionView';
import { reduceErrorMessage } from './ui/statusModel';
import { createToast } from './ui/toast';

// negotiate the boot locale once, before any consumer.
const LOCALE = negotiateLocale(
  [...new URLSearchParams(window.location.search).getAll('locale'), ...navigator.languages],
  Object.keys(CATALOGS),
);
setLocale(LOCALE);
document.documentElement.lang = LOCALE;
document.documentElement.dir = isRtl(LOCALE) ? 'rtl' : 'ltr';

// module-scope resolve (F-3 pattern); jitter injected so the resolver stays pure (AM12). The
// target kind decides first: an `official` or `test` target can resolve enabled, and a `local`
// one only when its shell document says its player turned telemetry on.
const TELEMETRY_CONFIG = resolveTelemetryConfig(
  {
    endpoint: import.meta.env.VITE_MR_OTLP_ENDPOINT as string | undefined,
    intervalMs: import.meta.env.VITE_MR_OTLP_INTERVAL_MS as string | undefined,
  },
  import.meta.env.DEV,
  Math.random(),
  TARGET_KIND,
  TELEMETRY_OPTED_IN,
);
// A single-player world or a friends server checks the player's account itself, from a one-use
// ticket this client gets for it (net/worldTicket.ts). A page in a browser gets that ticket from
// the account service, and only where the build names the service for worlds:
// WORLD_TICKET_ISSUER is the one read of that value, and every route a source uses is under it.
// The page of a single-player world signs in there by OIDC and holds the ID token. The page a
// friends server's own gate served holds no token: it leaves for the service and comes back with
// a code (net/bindTicket.ts), and a `private` target never gets the OIDC source, whatever the
// build names. A `private` target on any other page has no source: only the gate's page is
// allowed the post and the redemption, and only its origin is one the service returns to. The
// desktop shell's page holds no login token and signs in nowhere: where its shell offers the
// `worldTicket` verb (a build that names an account service for worlds), the source is that verb,
// and the shell names the world, so this page gives it no name. With no source, or in a browser
// no name this page authenticated the server by (`worldNameFor` names only a `local` or `private`
// target), `connect` gets no `world`: it joins as it would a server that checks nothing, and the
// module's answer is shown.
const SHELL_WORLD_TICKET =
  DESKTOP_SHELL && (TARGET_KIND === 'local' || TARGET_KIND === 'private')
    ? readShellHost(globalThis).worldTicket
    : undefined;
const WORLD_TICKET_ISSUER = DESKTOP_SHELL
  ? ''
  : ((import.meta.env.VITE_MR_WORLD_TICKET_ISSUER as string | undefined) ?? '');
const WORLD_NAME = worldNameFor({
  kind: TARGET_KIND,
  uri: URI,
  db: DB,
  fingerprint: WORLD_FINGERPRINT,
});
// Whether this is the page a friends server's own gate served.
const OWN_WORLD_PAGE = TARGET_KIND === 'private' && pageIsWorld(window.location.origin, URI);
const BIND_TICKETS =
  OWN_WORLD_PAGE && WORLD_TICKET_ISSUER !== ''
    ? createBindTicketSource(globalThis, {
        issuer: WORLD_TICKET_ISSUER,
        db: DB,
        returned: PAGE_BIND_RETURN,
      })
    : undefined;
let returnAnswersGate = BIND_TICKETS !== undefined;
// A friends server keeps a door on its own address (net/worldDoor.ts), and a world that has a
// password refuses the connection of an identity the door has not admitted. So that page, in a
// browser, knocks at the door of its own origin before it connects, whether or not the build
// names an account service. The desktop shell knocks itself before it opens the page, and no
// other target has a door this page may knock at.
const WORLD_DOOR =
  OWN_WORLD_PAGE && !DESKTOP_SHELL
    ? (given: DoorGiven) => knockAt(pageDoorPost(globalThis), given)
    : undefined;
const WORLD_ACCESS = (() => {
  if (SHELL_WORLD_TICKET !== undefined) {
    return { name: '', tickets: createShellTicketSource(SHELL_WORLD_TICKET) };
  }
  if (WORLD_TICKET_ISSUER === '' || WORLD_NAME === undefined) return undefined;
  if (TARGET_KIND === 'private') {
    return BIND_TICKETS === undefined ? undefined : { name: WORLD_NAME, tickets: BIND_TICKETS };
  }
  const oidc = createOidcClient(globalThis, {
    issuer: WORLD_TICKET_ISSUER,
    clientId: (import.meta.env.VITE_MR_OIDC_CLIENT_ID as string | undefined) ?? '',
    redirectUri: (import.meta.env.VITE_MR_OIDC_REDIRECT_URI as string | undefined) ?? '',
    uri: URI,
    db: DB,
  });
  // The return leg of a sign-in this page started is recorded for the next ticket. It sends
  // nothing: the exchange runs only when the connection asks the source.
  oidc.consumeReturnLeg();
  return {
    name: WORLD_NAME,
    tickets: createIdTokenTicketSource(globalThis, { issuer: WORLD_TICKET_ISSUER, oidc }),
  };
})();

// The player's text size (uif-13, UIF13.4): read and written on the root here, at import, so the
// stored step is in place before the first frame; Controls › Display changes it live.
let textStep = loadTextStep(browserStorage());
applyTextStep(document.documentElement, textStep);
// The hint host `shell/feedback.ts` reaches up through, installed before the first listener
// registers: whether the main menu is the top frame, and a repaint of it.
installHintHost({ menuOnTop: () => menuPlace() === 'top', repaintMenu: renderMenu });
// The menu host (`shell/menu.ts`), installed beside the hint host: the boot locale a gate's
// times are written in, and whether this client can ask a world for its account check.
installMenuHost({ locale: LOCALE, worldAccess: WORLD_ACCESS !== undefined });
// The command port (`shell/commandPort.ts`), installed beside the hint host: `dispatch` and
// `applyStack`, for the callers the shell's module map puts below the dispatcher.
installCommandPort({ dispatch, applyStack });
// The battle port (`shell/battleFrame.ts`), installed beside the command port: the stack as the
// battle frame reads it, and the outcome edge it clears while the results wait for the playback.
installBattlePort({ stack: () => contextStack, clearOutcomeEdge });
// A fault of the Gamepad API (the pad source reports its first one only) goes to the error ring,
// tagged so the F9 bundle tells it from a frame or handler throw.
installPadFaultSink((err) => {
  console.error('[pad] Gamepad API error', err);
  pushError('uncaught', `gamepad: ${normalizeError('uncaught', err).message}`);
});

// The resets of the views whose hide() is also their only reset of what a dropped link leaves
// behind (a lock an in-flight reducer promise never releases, a stale draft, challenge or board):
// `onReconnect` runs each one UNCONDITIONALLY, shown or not, on the stack or not (so-1). It overlaps
// the frames `reconnectSweep` closes by design (a shown one is hidden twice; every hide() here is
// idempotent): the sweep owns the close, this owns the reset. The menu holds no such state. Each
// row is the byte-identical `() => <view>?.hide()` of its view.
const RECONNECT_RESETS: readonly (() => void)[] = [
  () => profileView?.hide(),
  () => tradeSessionView?.hide(),
  () => shopView?.hide(),
  () => tradeView?.hide(),
  () => pvpView?.hide(),
  () => deployPanel?.hide(),
  () => resultsPanel?.hide(),
  () => tacticsBattle?.hide(),
  () => raisingView?.hide(),
  () => evolutionView?.hide(),
  () => leaderboardView?.hide(),
];

// The candidate memo counts each batch (shell/interact.ts): the first batch listener.
store.onBatchApplied(countInteractBatch);

/** Set by the connection's own claim callbacks (`onClaimPending`, `onClaimAwaitingAccount`), which
 *  it calls just BEFORE `onReady` / `onReconnect`. Their paint opens Profile on Account at once;
 *  a reconnect's sweep then closes Profile with every other frame it closes, so `onReconnect`
 *  shows the prompt its own cycle raised again at its tail. `onReady` sweeps nothing and only
 *  clears the mark. */
let claimRaised = false;

// The account screens' two batch listeners (shell/account.ts): the export assembly's recompute,
// which repaints an open Privacy section, then the Name section's current-name repaint while
// Profile is open.
store.onBatchApplied(recomputeExportAssembly);
store.onBatchApplied(repaintOwnName);

// Both gates go down once the player has joined: the own player row is in the store, unless the
// world has since said that the account does not own the game (shell/menu.ts). The same listener
// ends a returned code's answer to a gate: the code answers the gate the player left to sign in
// at, and once this identity has played on this page load a gate is a later event, which the
// player's press answers (`returnAnswersGate`, read where `connect` is handed its world gate).
store.onBatchApplied(() => {
  lowerGateOnJoin();
  if (returnAnswersGate && identity !== '' && store.player(identity) !== undefined) {
    returnAnswersGate = false;
  }
});

/** The catalogued line for a server this client cannot speak to, or whose content is not this
 *  client's: it says which side must update.
 *  A literal switch — catalog keys are never built dynamically. */
function protocolMismatchLine(side: ProtocolMismatch): string {
  switch (side) {
    case 'update-game':
      return i18nT('chrome.status.serverNewer');
    case 'update-server':
      return i18nT('chrome.status.serverOlder');
  }
}

// Collapses a CONSECUTIVE 60Hz thrower to ONE ring slot.
let lastFrameErrorMessage: string | null = null;

// Global capture of uncaught errors + unhandled rejections into the error ring (E-1/E-2).
window.addEventListener('error', (e) => pushError('uncaught', e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => pushError('unhandledrejection', e.reason));

// Server truth into the context stack, FIRST of the UI listeners: what a battle or a
// conversation drops is closed before any later listener shows the battle or the dialogue.
store.onBatchApplied(() => reconcileStack());
store.onBatchApplied(() => {
  // Belt: reconcileFromStore is total by construction (its own catch, shell/movement.ts); keep
  // the listener-level catch anyway so a future edit inside the body can
  // never starve sibling batch listeners.
  try {
    reconcileFromStore();
  } catch (err) {
    console.error('[reconcile] uncaught error in batch listener', err);
  }
});

// Escape is routed in the CAPTURE phase, so a view's own stopPropagation can no longer trap it
// (B5: Escape was dead inside a view that shields its fields). Every other key keeps the bubble phase,
// where those views' stopPropagation still shields their fields from the accelerator keys. Every
// key, a shielded one too (typing a name), makes the keycaps the keyboard's from the next paint.
window.addEventListener(
  'keydown',
  (e) => {
    noteInputSource('keys');
    if (e.code === 'Escape') handleKeyDown(e);
  },
  true,
);
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Escape') handleKeyDown(e);
});

window.addEventListener('keyup', handleKeyUp);

window.addEventListener('blur', releaseOnFocusLoss);
window.addEventListener('focus', padWindowFocused);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') releaseOnFocusLoss();
});

// --- the Monsters and Inventory refreshes (shell/screens.ts): on batch, each while it shows ---
store.onBatchApplied(() => refreshBox());
store.onBatchApplied(() => refreshRaising());

// --- battle view: refresh on batch, auto-show/hide --------
store.onBatchApplied(() => refreshBattle());
// ts-6b-7.2: the shown battle's clock rows feed the server-time estimate — after `refreshBattle`, which
// sets the shown battle, so a battle's first batch is already remembered.
store.onBatchApplied(feedServerClock);

// --- the screens that follow the store (shell/screens.ts), in this order: the dialogue paint
// and the deferred shop open's step, the quest log, the quest-completion acknowledgement, the
// heal frame, the shop, the trade sessions and the challenge panel -------------------------
store.onBatchApplied(paintDialogue);
store.onBatchApplied(refreshQuestLog);
store.onBatchApplied(acknowledgeQuest);
store.onBatchApplied(refreshHeal);
store.onBatchApplied(refreshShop);
store.onBatchApplied(followTradeSessions);
store.onBatchApplied(refreshChallenges);

// --- incoming requests (ctl-13) --------------------------------------
// A request that newly waits is announced once, with its banner line, and the open menu's Social
// badge follows the requests on the batch. Nothing opens and no focus moves. MUST be total.
store.onBatchApplied(() => {
  if (identity === '') return;
  try {
    const pending = pendingRequests(noticeInput());
    const arrived = pending.filter((n) => !announcedRequests.has(n.key));
    for (const n of arrived) markAnnounced(n.key);
    // One line for the batch. The banner's own when it stands for a request that just arrived
    // (several new trade requests read as their count); else the first new request's line, so an
    // older request holding the banner never hides a new one from the screen reader.
    const first = arrived[0];
    if (first !== undefined) {
      const banner = buildNotices(noticeInput()).find(
        (n): n is RequestNotice => n.kind === 'request',
      );
      const covers =
        banner !== undefined && arrived.some((n) => dismissKeys(banner).includes(n.key));
      announceNow(requestLine(covers && banner !== undefined ? banner : first));
    }
    const badged = pending.some((n) => !answeredRequests.has(n.key));
    followRequestBadge(badged);
  } catch (err) {
    console.error('[notices] batch listener error', err);
  }
});

// --- the leaderboard (shell/screens.ts): refreshed while it shows -------------------------
store.onBatchApplied(refreshLeaderboard);

// --- the session-event emit latches (shell/session.ts; rules: ui/battleEmitModel.ts) ------
// Two dedicated batch listeners, the battleStart / battleEnd latch and then the rankedMatch
// latch. Both are unconditional: neither is folded into the visibility-gated leaderboard
// listener above.
store.onBatchApplied(stepBattleEmit);
store.onBatchApplied(stepRankedEmit);

// --- the post-evolve reveal banner (shell/screens.ts) ---------------------------------------
store.onBatchApplied(paintEvolutionNotice);

// The LAST batch listener: mirror every server overlay this batch's listeners showed or hid (a
// server-opened dialogue, a battle auto-show) so its push clears held before the next frame.
// Then every open frame's adapter observes the batch. It must stay last: a frame this batch
// pushed starts from its `init` (the Social frame's ran at its open), and every view render of
// the batch has already run.
store.onBatchApplied(() => {
  syncStack();
  screenHost.observe(contextStack, screenCtx);
});

// D-17.5-E: DEV-only test hooks. Only the window ASSIGNMENTS are gated —
// the hooks themselves are imported from shell/devHooks.ts, which registers nothing at import.
if (import.meta.env.DEV) {
  (window as unknown as { __game: typeof snapshot }).__game = snapshot;
  (window as unknown as { __mrTrade: typeof mrTradeHook }).__mrTrade = mrTradeHook;
  (window as unknown as { __mrPvp: typeof mrPvpHook }).__mrPvp = mrPvpHook;
  (window as unknown as { __mrTactics: typeof mrTacticsHook }).__mrTactics = mrTacticsHook;
}

// the build stamp is UNGATED — present in the production playtest build,
// the deliberate contrast with the DEV-gated debug hooks above. The M-playtest-b F9
// bug-report bundle reads window.__mrBuild to pin which build a finding came from; it carries
// only non-secret build metadata (short sha + timestamp), so there is no leak/authz concern.
(window as unknown as { __mrBuild: typeof BUILD_INFO }).__mrBuild = BUILD_INFO;

async function main(): Promise<void> {
  // surface the build stamp in the non-intrusive corner element (#build-stamp
  // in index.html). BUILD_INFO is ungated, so this shows in the production playtest build too.
  const buildStampEl = document.getElementById('build-stamp');
  if (buildStampEl !== null) buildStampEl.textContent = formatBuildStamp(BUILD_INFO);

  const [
    { BoxView: BoxViewClass },
    { RaisingView: RaisingViewClass },
    { EvolutionView: EvolutionViewClass },
    { DialogueView: DialogueViewClass },
    { QuestLogView: QuestLogViewClass },
    { HealView: HealViewClass },
    { ShopView: ShopViewClass },
    { TradeView: TradeViewClass },
    { PvpView: PvpViewClass },
    { LeaderboardView: LeaderboardViewClass },
    { RenameView: RenameViewClass },
    { TradeSessionView: TradeSessionViewClass },
    { HelpView: HelpViewClass },
    { MenuView: MenuViewClass },
    { ClaimView: ClaimViewClass },
    { SessionView: SessionViewClass },
    { PrivacyView: PrivacyViewClass },
    { ControlsView: ControlsViewClass, savedLine },
    { ProfileView: ProfileViewClass },
  ] = await Promise.all([
    import('./ui/boxView'),
    import('./ui/raisingView'),
    import('./ui/evolutionView'),
    import('./ui/dialogueView'),
    import('./ui/questLogView'),
    import('./ui/healView'),
    import('./ui/shopView'),
    import('./ui/tradeView'),
    import('./ui/pvpView'),
    import('./ui/leaderboardView'),
    import('./ui/renameView'),
    import('./ui/tradeSessionView'),
    import('./ui/helpView'),
    import('./ui/menuView'),
    import('./ui/claimView'),
    import('./ui/sessionView'),
    import('./ui/privacyView'),
    import('./ui/controlsView'),
    import('./ui/profileView'),
  ]);
  const worldRenderer = new WorldRenderer();
  adoptRenderer(worldRenderer);
  const mount = document.getElementById('app');
  if (mount !== null) {
    mountBattleFrame(mount); // bt-12: the lazily built deploy / results panels mount here
    // A battle's first show waits for the own slide onto the tile that started it.
    installIntroHold(introHeld);
    await worldRenderer.init(mount, rawMap);
    // render/world.ts appends app.canvas to this same mount and puts
    // role="application"/tabindex="0" on it: the canvas is found through the mount.
    mountWorldCanvas(mount.querySelector('canvas'));
    // Touch on the canvas is the game's (styles.css: touch-action none), never a browser pan.
    worldCanvasEl?.classList.add('mr-world-canvas');
    installResizeHandler(worldRenderer, window); // fit the stage to the window + on resize
    mountViews({
      boxView: new BoxViewClass(mount, {
        onSetNickname: (monsterId, nickname) =>
          dispatch({ kind: 'setNickname', monsterId, nickname }),
        onNicknameOpened: askForKeyboard,
        onSetPartySlot: (monsterId, slot) => dispatch({ kind: 'setPartySlot', monsterId, slot }),
        partySlotNone: PARTY_SLOT_NONE,
      }),
    });
    mountViews({ raisingView: new RaisingViewClass(mount) });
    mountViews({
      evolutionView: new EvolutionViewClass(mount, {
        onEvolve: (monsterId, toSpecies) => dispatch({ kind: 'evolve', monsterId, toSpecies }),
      }),
    });
    // dialogue / quest log / heal DOM shells.
    mountViews({ dialogueView: new DialogueViewClass() });
    mountViews({ questLogView: new QuestLogViewClass() });
    mountViews({ healView: new HealViewClass() });
    // shop and trade DOM shells: buy/sell and rename run
    // through the performCare core (frozen gate, await of the SDK promise, exactly one feedback
    // line) inside `dispatch`.
    mountViews({
      shopView: new ShopViewClass({
        onBuy: (shopId, itemId) => dispatch({ kind: 'buy', shopId, itemId, qty: 1 }),
        onSell: (itemId) => dispatch({ kind: 'sell', itemId, qty: 1 }),
      }),
    });
    mountViews({ tradeView: new TradeViewClass() });
    // PvP challenge overlay: the lifecycle callbacks RETURN the promise.
    mountViews({
      pvpView: new PvpViewClass({
        onAccept: (challengeId) => dispatch({ kind: 'acceptChallenge', challengeId }),
        onDecline: (challengeId) => dispatch({ kind: 'declineChallenge', challengeId }),
        onCancel: (challengeId) => dispatch({ kind: 'cancelChallenge', challengeId }),
      }),
    });
    // Leaderboard DOM shell. ZERO-arg construction — RL-15: the
    // leaderboard is a pure subscription view; there is no client write path to profile.
    mountViews({ leaderboardView: new LeaderboardViewClass() });
    // How to Play — no reducer callback: its one handler speaks a tab change or an opened entry
    // through the live region (the Report a problem row is a screen command, uif-14b). Opened by Select (R or Slash); `openHelp` binds its content.
    mountViews({ helpView: new HelpViewClass({ announce: announceNow }) });
    // The menu view only paints and forwards clicks; keys reach the menu through the router.
    mountViews({ menuView: new MenuViewClass({ onInput: handleMenuPointer }) });
    // The guest-claim prompt (Profile's Account section). Its actions drive the pure claimModel;
    // the AUTHORITATIVE join veto is decideJoin's (net/joinGate.ts), so these are UI-only.
    const claimHandlers: ClaimViewHandlers = {
      onSignIn: () => void dispatch({ kind: 'claimSignIn' }),
      onJoin: () => void dispatch({ kind: 'claimJoin' }),
      onDeclineRequested: () => applyClaim({ kind: 'decline-requested' }),
      onDeclineConfirmed: () => void dispatch({ kind: 'claimDecline' }),
      onDeclineCancelled: () => applyClaim({ kind: 'decline-cancelled' }),
      // Every close cancels an armed decline (the privacy rule), in `shell/account.ts`.
      onDismissed: () => cancelArmedDecline(),
    };
    const accountSection = new ClaimViewClass(claimHandlers);
    mountViews({ claimView: accountSection });
    const privacyHandlers: PrivacyViewHandlers = {
      onDeleteRequested: () => applyPrivacy({ kind: 'delete-requested' }),
      onDeleteConfirmed: () => void dispatch({ kind: 'deleteAccount' }),
      onConfirmCancelled: () => applyPrivacy({ kind: 'confirm-cancelled' }),
      onCancelDeletion: () => void dispatch({ kind: 'cancelAccountDeletion' }),
      onExportRequested: () => void dispatch({ kind: 'requestDataExport' }),
      onExportDownload: () => downloadExportBundle(),
      onUnbindRequested: () => applyPrivacy({ kind: 'unbind-requested' }),
      onUnbindConfirmed: () => void dispatch({ kind: 'unbindWorldAccount' }),
      onDismissed: () => applyPrivacy({ kind: 'confirm-cancelled' }),
      // Where focus goes when a render refuses the focused control: the frame's Close.
      fallbackRow: () => profileView?.closeRow,
    };
    const privacySection = new PrivacyViewClass(privacyHandlers);
    mountViews({ privacyView: privacySection });
    // The session-lifecycle overlay (registry-external). Its actions drive
    // the pure sessionModel; a confirmed continue-anonymously routes to conn.continueAnonymously().
    // Retry and the confirmed Yes each start a connection attempt, so they need the connection
    // object and not a live link: under the terminal the link is always frozen.
    const sessionHandlers: SessionViewHandlers = {
      onContinueRequested: () => applySession({ kind: 'continue-anonymously-requested' }),
      onContinueConfirmed: () =>
        applySession({
          kind: 'continue-anonymously-confirmed',
          hasConnection: conn !== undefined,
        }),
      onConfirmCancelled: () => applySession({ kind: 'confirm-cancelled' }),
      onRetry: () => applySession({ kind: 'retry-requested', hasConnection: conn !== undefined }),
    };
    mountViews({ sessionView: new SessionViewClass(sessionHandlers) });
    // The rename form (Profile's Name section): its own Enter (and submit click) commits through
    // `dispatch`; the view's #pending lock is reset by its own .finally().
    const nameSection = new RenameViewClass({
      onSubmit: (name) => dispatch({ kind: 'setProfileName', name }),
      bindings: () => bindings,
    });
    mountViews({ renameView: nameSection });
    // The Profile frame takes the three sections built above, in column order.
    mountViews({
      profileView: new ProfileViewClass({
        name: nameSection,
        account: accountSection,
        privacy: privacySection,
      }),
    });
    // Controls: the view reads the live tables, and its requests replace them at once.
    const controlsHandlers: ControlsViewHandlers = {
      bindings: () => bindings,
      padBindings: () => padBindings,
      inputSource: () => lastSource,
      onClear: (accel) =>
        applyTables(clearAccel(bindings, accel), clearPadAccel(padBindings, accel)),
      onReset: resetAllBindings,
      textStep: () => textStep,
      // Only `--mr-text-step` moves: the UI scale, the renderer and the world are untouched.
      onTextStep: (step) => {
        textStep = step;
        applyTextStep(document.documentElement, step);
        return saveTextStep(browserStorage(), step);
      },
      onCancelCapture: cancelControlsCapture,
      announce: (text) => announceNow(text),
      onOutcome: (text, saved) =>
        toastControls(saved ? 'controls-saved' : 'controls-save-failed', text, saved),
    };
    mountViews({ controlsSavedLine: savedLine });
    mountViews({ controlsView: new ControlsViewClass(controlsHandlers) });
    // The session editor issues nothing itself: its screen's commands run through `dispatch`, and
    // its Close button closes the frame as B does.
    mountViews({
      tradeSessionView: new TradeSessionViewClass({
        announce: (text) => announceNow(text),
        onClose: closeTradeEditor,
      }),
    });
  }

  // create the status surface BEFORE the connection opens (`connect(...)`), so no connection
  // lifecycle callback can ever report into the void.
  const status = document.createElement('div');
  status.id = 'status';
  // ctl-7a: inside the game screen and out of the page flow (.mr-status), so a status line can
  // never add scroll height. The shell-less boot tests have no #game-screen: body is the fallback.
  const gameScreen = document.getElementById('game-screen') ?? document.body;
  // The frame layer hosts the runtime-built frames below (CTL7A.2); same body fallback.
  const frameLayer = document.getElementById('frame-layer') ?? document.body;
  status.className = 'mr-status';
  gameScreen.appendChild(status);
  mountFeedback({ statusEl: status });
  // The toast region, beside it and out of the flow (.mr-toast), above every frame.
  mountFeedback({ toastChrome: createToast(document, gameScreen) });

  // ONE pointer dispatcher on the game screen (ctl-15): clicks, right-clicks, long-presses and
  // hover become button presses (a dialogue choice too: a seek plus A through its screen). Not
  // attached to the shell-less boot's body fallback, which would make it a page-wide listener.
  const pointerScreen = document.getElementById('game-screen');
  if (pointerScreen !== null) {
    mountPointerSource(
      new PointerSource(pointerScreen, () => worldCanvasEl, {
        top: pointerTop,
        press: pointerPress,
        capturing: () => controlsCapture() !== null,
        cancelCapture: cancelControlsCapture,
      }),
    );
  }

  // The hint bar (ctl-13): painted every frame from `hintBar(...)`; a click on any chip is a press
  // of its button through the pointer source.
  const hintBarEl = document.getElementById('hint-bar');
  if (hintBarEl !== null) mountViews({ hintBarView: new HintBarView(hintBarEl) });
  // Painted once now, so the bar is never blank before the first frame.
  hintBarView?.render(hintBar(contextStack, keycap, []), null);

  // The on-world interact prompt — a small frame in the frame layer (.mr-frame--prompt:
  // pointer-events:none so it can NEVER shadow a click meant for the canvas or a frame beneath;
  // z-index below the overlays; translate(-50%,-100%) hangs the label above the anchor, the
  // tile-top centre). The frame layer fills the viewport, so screenFor()'s viewport coordinates
  // are its coordinates. Positioned each frame via renderer.screenFor(...).
  const interactPromptEl = document.createElement('div');
  interactPromptEl.id = 'interact-prompt';
  interactPromptEl.className = 'mr-frame mr-frame--prompt';
  interactPromptEl.style.display = 'none';
  frameLayer.appendChild(interactPromptEl);
  // ctl-10a: it holds either the chip text or, while a world sheet is open, that sheet: the kit's
  // ContextSheet (uif-12, UIF12.1), hung where the prompt hangs and never placed by the kit. The
  // `[data-context-sheet]` root is what lets the pointer source click its rows and close it from a
  // click elsewhere. Memoized last-applied state: DOM writes happen ONLY when the (text or rows,
  // screen position) key changes — never unconditionally per frame.
  const interactChipTextEl = document.createElement('span');
  const interactSheet = createContextSheet(document, { frame: 'interact' });
  interactPromptEl.append(interactChipTextEl, interactSheet.root);
  let lastPromptKey = 'none';

  // The deletion-grace countdown banner — created at runtime beside
  // #interact-prompt, and deliberately NOT an overlay: it must be visible
  // WHENEVER the window is live, not only once the player opens something. It carries no
  // aria-live and no implicit-live role: a region that changes every second would interrupt an
  // assistive-technology user continuously; ui/liveRegion.ts stays the sole announcement owner.
  // A top-centred frame in the frame layer (.mr-frame--banner), styled by class (CTL7A.2/7A.3).
  const privacyCountdownEl = document.createElement('div');
  privacyCountdownEl.id = 'privacy-countdown';
  privacyCountdownEl.className = 'mr-frame mr-frame--banner';
  privacyCountdownEl.style.display = 'none';
  frameLayer.appendChild(privacyCountdownEl);
  // The memo key is the RENDERED LABEL (`null` when nothing should show): the derived remaining
  // time changes every frame, the label once a second.
  let lastCountdownLabel: string | null = null;
  const renderPrivacyCountdown = (label: string | null): void => {
    if (label === lastCountdownLabel) return;
    lastCountdownLabel = label;
    // The hide arm is load-bearing: without it a cancelled deletion — or a dead session — leaves
    // a frozen deadline on screen for the rest of the page's life.
    privacyCountdownEl.textContent = label ?? '';
    privacyCountdownEl.style.display = label === null ? 'none' : 'block';
  };

  // The post-evolve reveal banner — the same runtime-constructed,
  // non-overlay shape as the countdown above. OK acks exactly ONE entry (the head is the only
  // reveal on screen); the two benign stale-banner races are swallowed, everything else is
  // rethrown into sendGuarded's single status reporter.
  // the second constructor argument is the injected sink pair — `announce`
  // reaches the one live region through its existing singleton, `returnFocus` reaches the house
  // landing place. The banner itself decides WHEN each fires; this is only WHERE.
  // Its mount is made inside #game-screen first (the banner adopts it by id), so a focused OK button
  // is focus inside the game screen and keeps the keys (CTL11B.1).
  const noticeMount = document.createElement('div');
  noticeMount.id = 'evolution-notice';
  gameScreen.appendChild(noticeMount);
  mountViews({
    evolutionNoticeBanner: new EvolutionNoticeBanner(
      () =>
        sendGuarded('ackEvolutionNotices', () =>
          conn
            ?.live()
            ?.reducers.ackEvolutionNotices({ count: 1 })
            .catch((err: unknown) => {
              if (!isBenignAckRejection(reduceErrorMessage(err, 'ackEvolutionNotices'))) throw err;
            }),
        ),
      {
        announce: (m) => announceNow(m),
        returnFocus: () => worldCanvasEl?.focus(),
      },
    ),
  });
  mountViews({ evolutionNoticeOk: noticeMount.querySelector('button') ?? undefined });

  // mount the F9 error overlay (self-mounting, starts hidden,
  // non-blocking pointer-events:none). pushError renders into it on the first error.
  mountViews({ errorOverlayView: new ErrorOverlayView() });

  // Fire-and-forget (never awaited: the SDK chunk must not delay connect()) and contractually
  // non-rejecting (T-P1). Host reads happen HERE — the observability modules are host-blind.
  startClientTelemetry(TELEMETRY_CONFIG, {
    loadSdk: loadOtelSdk,
    buildSha: BUILD_INFO.sha,
    hints: {
      userAgent: navigator.userAgent,
      maxTouchPoints: navigator.maxTouchPoints,
    },
  }).then((t) => {
    adoptTelemetry(t);
    telemetry.recordWasmReady(WASM_READY_MS);
    telemetry.setZone(rawMap.zone_id);
  });

  const link = connect({
    uri: URI,
    db: DB,
    store,
    signIn: SIGN_IN_MODE,
    shellAccount: SHELL_ACCOUNT,
    targetKind: TARGET_KIND,
    desktop: DESKTOP_SHELL,
    world: WORLD_ACCESS,
    door: WORLD_DOOR,
    onWorldGate: (event) => {
      // The gate is this page's own paint: a failure in it is recorded here and never thrown at
      // the caller, which is a connection's check or the door's pass and carries no error of it.
      try {
        // A first visit that stops at the door has joined nothing: the host notice stands beside
        // the door's own sentence and stays due, and the first join marks it seen.
        if (event.kind === 'door' && hostNoticeDue(TARGET_KIND, browserStorage(), URI, DB)) {
          standHostNotice(i18nT('chrome.status.privateHostNotice'));
        }
        applyWorldGate(event);
        // A world that knows this identity answers with its gate and asks for no ticket. A page
        // that came back from a sign-in holds a code for exactly that check, so it is made here
        // and not left to a second press.
        if (
          returnAnswersGate &&
          (event.kind === 'not-entitled' || event.kind === 'moved') &&
          BIND_TICKETS?.holdsCode() === true
        ) {
          link.checkIn();
        }
      } catch (err) {
        reportPaintError(err);
      }
    },
    onWorldLink: noteWorldLink,
    clientProtocol: PROTOCOL_VERSION,
    clientContentVersion: CONTENT_VERSION,
    authIssuer: OIDC_ISSUER,
    authClientId: OPERATED_BY_US ? (import.meta.env.VITE_MR_OIDC_CLIENT_ID ?? '') : '',
    authRedirectUri: import.meta.env.VITE_MR_OIDC_REDIRECT_URI ?? '',
    accountRequired: ACCOUNT_REQUIRED,
    // The connection withheld its join, or the server refused one for ownership: the sign-in gate.
    // The first arrives just before `onReady` / `onReconnect`, the second after them.
    onAccountRequired: () => applySignInGate({ kind: 'account-required' }),
    onOwnershipRefused: () => applySignInGate({ kind: 'ownership-refused' }),
    // Undefined unless VITE_MR_DEVLOG is set — then the connection installs the
    // outbound-log Proxy. Bare identifier by design (no inline sink: the ring must stay
    // unreachable from the send path).
    onSend: sendLogger,
    onReady: (id) => {
      adoptIdentity(id);
      // A screen opened before the join must not be remembered into this identity's session.
      screenHost.forget();
      resetTradeSessionState();
      forgetRequests();
      // record the connect edge (identity-hex is the allowed field, U-3).
      eventRing.push(makeConnect(identity));
      markReady();
      // A successful connection clears any session terminal overlay.
      applySession({ kind: 'connected' });
      // The claim prompt this connect raised, if any, is up and stays: nothing swept it.
      claimRaised = false;
      // A private server's host owns the database: the first join says so, once per server.
      const deviceStorage = browserStorage();
      if (hostNoticeDue(TARGET_KIND, deviceStorage, URI, DB)) {
        const notice = i18nT('chrome.status.privateHostNotice');
        route('privacy-notice', notice);
        // A gate shows it in a line of its own, beside the gate's sentence.
        standHostNotice(notice);
        markHostNoticeSeen(deviceStorage, URI, DB);
      }
      // A gate raised ahead of this snapshot shows now that the identity is known.
      showSignInGate();
    },
    // The store now holds the applied snapshot, so the reseed latch may resolve on this flush.
    onHydrated: () => {
      noteHydrated();
      // A reconnect that finds the own rows alive releases a direction they may still hold.
      noteRejoinHydrated(store.player(identity) !== undefined);
    },
    onReconnect: (id) => {
      // a rebuild can mint a NEW identity — refresh FIRST so every
      // identity-gated listener (and the connect event below) sees this connection's identity.
      const sameIdentity = id === identity;
      adoptIdentity(id);
      // the cached artifact is shell/account.ts state, not store state, so store.reset()
      // cannot reach it — and a rebuild can mint a NEW identity. Dropped here so the previous
      // identity's personal-data export is never downloadable by the next one.
      dropExportAssembly();
      // Arm the battle reseed BEFORE resetPredictionState clears the active battle: a surviving
      // Ongoing battle is re-baselined on the first post-hydration batch instead of re-emitting
      // battleStart. A 2nd drop while a reseed is pending keeps the FIRST capture, and the
      // hydration flag is cleared UNCONDITIONALLY so the reseed waits for THIS connection's.
      armEmitReseed();
      clearHydration();
      // A notice queued on the dropped link and the quest-acknowledgement baseline are stale;
      // the next baseline is the first hydrated batch of this connection.
      resetStatusNotice();
      resetQuestAck();
      // Clean re-init: the store already dropped stale rows; rebuild prediction and
      // drop the own slide clock so the post-reconnect re-seed starts fresh.
      // Zone state is corrected by the reconcile listener's state-based check on
      // the first post-reconnect batch (12.5c-1 — no special zone logic needed here).
      resetPredictionState();
      // The battle frame is the reconnect's alone to reset: the rows this connection delivers are
      // a snapshot, so a battle already finished in it is dismissed at first sight, and the shell
      // forgets a submit the dropped link lost. A zone switch keeps the frame as it is.
      resetBattleFrame();
      // The server clock is per connection: this one's write stamps start the estimate over.
      serverClock.forgetWrites();
      resetSenderForReconnect(sameIdentity);
      // The stack closes what the reset drops (so-1): synced first, so an overlay shown since the
      // last sync is a frame too, then every frame `reconnectSweep` names is popped and closed
      // through its view's own hide path — the menu and what it opened (a child may
      // read store state the reset invalidated), and a frame opened over a battle, which a
      // re-delivered row of that battle would find still stamped, keep, and show the battle above.
      // Never the dialogue: a conversation is the server's to end.
      sweepForReconnect();
      // ...and every view whose hide() also clears what a dropped link leaves behind is reset
      // UNCONDITIONALLY, shown or not, on the stack or not: the SDK never settles an in-flight
      // reducer promise after a link drop, so .finally() may never run and its lock (a dead submit
      // button forever) is released only here; the rest drop a stale draft, challenge or board.
      for (const reset of RECONNECT_RESETS) reset();
      // the same never-settling-promise class for the
      // dialogue dismiss lock. It used to self-heal through the server deleting the
      // player_conversation row on disconnect; that delete now runs only when the identity's
      // LAST live connection ends, so an overlapping reconnect re-delivers the row and the
      // lock would stay held forever (dead Escape-dismiss + dead greet-then-shop button).
      // The reset also drops a pending shop open, whose id the store reset invalidated.
      stepShopOpen({ kind: 'reconnect' });
      // The same never-settling-promise class as the view resets above, for the privacy
      // surface's `inFlight` lock. Clearing the memo makes the next frame re-pump
      // `account-changed`, which clears `inFlight` — without it, a drop during an export requested
      // while the phase was already `unknown` (the ordinary guest state) leaves all three controls
      // disabled, with no notice, for the life of the page.
      forgetPrivacyCountdown();
      // The store was reset, so a bound shop or heal id may name a row it does not hold. The
      // requested tabs and what the screens remember go with the session too.
      unbindForReconnect();
      resetTradeSessionState();
      screenHost.forget();
      forgetRequests();
      // The SDK never settles a reducer promise after a drop: a care sent before it would hold its
      // monster's in-flight slot for the life of the page.
      clearCareInFlight();
      // The "connection lost — reconnecting…" hint and any toast are now stale.
      resetFeedbackSinks();
      // record the reconnect edge as a fresh connect (the refreshed identity).
      eventRing.push(makeConnect(identity));
      // A successful reconnect clears any session terminal overlay.
      applySession({ kind: 'connected' });
      // The same never-settles class, at the TAIL on purpose — store.reset()
      // runs on the drop edge and the post-rebuild flush is a later microtask, so a reset here can
      // never be re-disabled by a stale render.
      evolutionNoticeBanner?.reset();
      // The claim prompt this reconnect raised, if any: the sweep above closed Profile with every
      // other frame it closes, so the prompt is shown again and is what is left on screen. A
      // reconnect that raised none re-opens nothing.
      if (claimRaised) {
        claimRaised = false;
        renderClaim();
      }
      // The sweep closed the menu frame and the reset above cleared the status line: a gate that
      // is still up shows again, last.
      showSignInGate();
    },
    // onOwnWarp delegates to switchZone (idempotent — no-op if rawMap
    // already matches). Fires on live-warp character onUpdate (lower latency path);
    // the reconcile listener's state-based check handles a character INSERTED in a
    // zone other than the one drawn (no onUpdate). Both paths are safe to call: switchZone
    // checks rawMap.zone_id before doing any work.
    onOwnWarp: (newZoneId) => {
      switchZone(newZoneId);
    },
    // Every character row is offered to the one server clock with the zone the frame loop draws
    // (an update of that zone is a write-stamp sample).
    onCharacterRow: (offer, row, arrivalMs) => {
      serverClock.offerRow(offer, row, arrivalMs, rawMap.zone_id);
    },
    zoneWarps,
    onScopeSettled: (settled) => {
      revealWorldAfterScopeEdge(settled);
    },
    // Lifecycle failures become user-visible via the status
    // line (reportError also console.errors); pre-M13.5b this was console-only.
    onError: (where, message) => {
      reportError(
        where === 'link' ? 'world-disconnect' : 'connect-failure',
        `${where}: ${message}`,
      );
      // emit disconnect ONLY on the link-level edge — not for other `where`
      // values (which fire for non-link failures too).
      if (where === 'link') eventRing.push(makeDisconnect());
    },
    // The connection left a server it cannot speak to, or one that runs other content, and builds
    // no other one: the world hint says which side must update, until reload. A session terminal
    // is hidden too: on a refused page its actions cannot do anything (`connected` is the one
    // event that hides it).
    onProtocolMismatch: (side) => {
      reportError('protocol-mismatch', protocolMismatchLine(side));
      applySession({ kind: 'connected' });
    },
    // The session-lifecycle terminals drive the registry-external overlay.
    onSessionExpired: () => applySession({ kind: 'session-expired' }),
    onAuthServiceUnreachable: () => applySession({ kind: 'auth-service-unreachable' }),
    // AUTH-48: a failed FIRST sign-in routes to the claim UI (never the session overlay): the
    // paint opens Profile on Account, and a Profile already open moves its cursor there.
    // The sign-in gate records every failure and says it while it is up. Where a gate is up, or
    // will be (a target that requires an account up front), the claim UI is not opened as well.
    // The account service refuses a Steam ticket with one answer whatever its cause, and the one
    // a player can act on is a Steam account that does not own the game: that refusal raises
    // the not-owned screen, with the store row, under its own line.
    onSignInFailed: (reason) => {
      const gateUp = signInGateView() !== undefined;
      if (reason === 'steam-refused') applySignInGate({ kind: 'ownership-refused' });
      applySignInGate({ kind: 'sign-in-failed', reason });
      if (gateUp || ACCOUNT_REQUIRED) return;
      const wasOpen = profileView?.visible === true;
      applyClaim({ kind: 'sign-in-failed', reason });
      if (wasOpen) profileView?.focusSection('account');
    },
    // The reconnect-triggered guest-claim lifecycle. The connection calls these two just before
    // `onReady` / `onReconnect` (`claimRaised`).
    onClaimPending: (code) => {
      claimRaised = true;
      applyClaim({ kind: 'claim-pending', code });
    },
    onClaimAwaitingAccount: () => {
      claimRaised = true;
      applyClaim({ kind: 'claim-awaiting-account' });
    },
    onClaimResult: (result) => {
      if (result.ok) {
        applyClaim({ kind: 'claim-succeeded' });
        return;
      }
      // AUTH-51 / D15: the ONLY authoritative "am I signed in" signal is store.ownAccount(identity),
      // the row the SERVER wrote — its claimedFrom disambiguates ERR_INVALID_CODE.
      applyClaim({
        kind: 'claim-rejected',
        message: result.message,
        claimedFrom: store.ownAccount(identity)?.claimedFrom,
      });
    },
  });
  adoptConnection(link);

  // Frame loop is wrapped in try/catch so a wasm/predictor throw does not
  // kill the loop permanently. rAF re-arm is in `finally` so it always fires, even
  // on error. The reconcile call is inside the batch-listener's try-catch (above).
  // The world interaction chip (ctl-10a) and the world sheets (uif-12): what A does with what the
  // character faces, or the open sheet. Hidden under any frame, on a battle base and under the
  // session terminal. Painted by the frame tick and, so a pointer seek sees its row cursor move,
  // after every pointer press. Answers what the hint bar needs from the same reads.
  const paintPrompt = (): { chip: InteractChip | null; pending: readonly RequestNotice[] } => {
    const live = worldBaseLive(); // first: it closes a sheet the world no longer owns
    const pending = livePending();
    screenHost.settleRequest(pending); // a withdrawn or answered request's sheet closes
    const sheet = screenHost.sheet;
    const request = screenHost.request;
    const chip = facedChip(live);
    const anchor =
      sheet !== null
        ? sheet.entries[0]?.candidate
        : chip?.kind === 'single'
          ? chip.candidate
          : (chip ?? undefined);
    // The request sheet (ctl-13) has no faced thing to hang from: it sits low and centred.
    const promptPos =
      request !== null
        ? { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight * 0.7) }
        : anchor !== undefined
          ? renderer?.screenFor({ x: anchor.anchorWorldX, y: anchor.anchorWorldY })
          : undefined;
    // The confirm's row and cursor are in the signature: a Yes / No move must repaint. So is the A
    // keycap the picker's accessible name carries, which follows the last-used device.
    const promptSig =
      request !== null
        ? `request|${request.notice.key}|${request.nav.item}|${requestLine(request.notice)}`
        : sheet !== null
          ? `sheet|${interactKeycap()}|${sheet.nav.item}|${sheet.entries.map((e) => e.key).join(',')}|${sheet.confirm?.key ?? ''}|${sheet.confirm?.nav.item ?? ''}|${sheet.confirm?.sizes.join(',') ?? ''}`
          : chip !== null
            ? interactChipText(chip)
            : null;
    const promptKey =
      promptSig !== null && promptPos !== undefined
        ? `${promptSig}|${promptPos.x}|${promptPos.y}`
        : 'none';
    if (promptKey === lastPromptKey) return { chip, pending };
    lastPromptKey = promptKey;
    const rows = interactSheet.rows;
    let sheetShown = false;
    if (promptSig !== null && promptPos !== undefined) {
      const asked =
        sheet?.confirm == null
          ? undefined
          : sheet.entries.find((e) => e.key === sheet.confirm?.key);
      interactChipTextEl.textContent = '';
      if (request !== null) {
        // The request sheet (ctl-13): who asks what, then Accept / Decline / View.
        const heading = requestLine(request.notice);
        renderContextSheet(interactSheet, {
          variant: 'list',
          title: heading,
          layout: requestSheetLayout,
          state: request.nav,
          fill: (el, item) => {
            el.textContent = requestRowLabel(item.key);
          },
        });
        // The listbox's own name, the heading's words (CTL13: read without the title's id).
        rows.setAttribute('aria-label', heading);
        sheetShown = true;
      } else if (sheet !== null && sheet.confirm !== null && asked !== undefined) {
        // The Challenge confirm (ctl-10b; bt-15 BT15.1): the question, then the party-size rows
        // (largest first) and No, each word a literal catalog key.
        const question = tf('interact.confirm.challenge', { name: interactName(asked.candidate) });
        renderContextSheet(interactSheet, {
          variant: 'confirm',
          question,
          layout: challengeLayout(sheet.confirm.sizes),
          state: sheet.confirm.nav,
          fill: (el, item) => {
            el.textContent = sizeRowLabel(item.key);
          },
        });
        rows.setAttribute('aria-label', question);
        sheetShown = true;
      } else if (sheet !== null) {
        const byKey = new Map(sheet.entries.map((e) => [e.key, e]));
        renderContextSheet(interactSheet, {
          variant: 'list',
          layout: sheetLayout(sheet.entries),
          state: sheet.nav,
          fill: (el, item) => {
            // The one row that names no entry is Close (uif-12, UIF12.2): the kit's word.
            const row = byKey.get(item.key);
            el.textContent =
              row === undefined
                ? closeRowLabel()
                : tf('interact.entry', {
                    verb: interactVerb(row.action),
                    name: interactName(row.candidate),
                  });
          },
        });
        // The listbox's accessible name: this variant has no visible title.
        rows.setAttribute('aria-label', tf('interact.choose', { key: interactKeycap() }));
        sheetShown = true;
      } else {
        interactChipTextEl.textContent = promptSig;
      }
      interactPromptEl.style.left = `${promptPos.x}px`;
      interactPromptEl.style.top = `${promptPos.y}px`;
      interactPromptEl.style.display = 'block';
    } else {
      interactPromptEl.style.display = 'none';
    }
    // Rows never outlive their sheet, shown or not.
    if (!sheetShown) {
      closeContextSheet(interactSheet);
      rows.removeAttribute('aria-label');
    }
    // One border: the prompt's own chrome steps aside while it holds a sheet (styles.css).
    interactPromptEl.classList.toggle('mr-prompt--sheet', sheetShown);
    return { chip, pending };
  };
  // pointerPress is dead under the session terminal, so this paint never runs there.
  mountWorldPrompt(paintPrompt);

  const frame = (): void => {
    try {
      syncStack(); // a server overlay shown, or a player view closed, outside a keydown or batch
      // The pad, on the stack as synced just now: ahead of the session gate's early return (while
      // the gate blocks, it works the session terminal) and of the menu auto-repeat below.
      pollPad();
      // A toast expires on the frame clock even while the session terminal owns the screen.
      tickToast(performance.now());
      // the session terminal also outranks the render/dispatch loop —
      // skip this frame's held step so the predictor never ghost-walks into a dead link.
      // The rAF re-arm lives in this loop's finally, so an early return skips work, not the loop.
      if (sessionGateBlocks()) {
        // The session terminal means the store is no longer a live view of this account, and the
        // person at the keyboard may not be the one who scheduled the deletion — so the deadline
        // comes DOWN rather than freezing at its last value.
        renderPrivacyCountdown(null);
        return;
      }
      // The waiting line of Controls follows the device last pressed. Read after the presses were
      // handled: one that ended its capture changes no line.
      controlsView?.refreshPrompt();
      const now = performance.now();
      // bt-12 (BT12.4): the results auto-advance — the outcome frame has been on top for the
      // presentation results cap and the results panel is what it shows: continue it, once per shown
      // edge (a frame over it nulls the edge, so the countdown pauses and restarts when it resurfaces).
      if (takeResultsAutoContinue(now)) void dispatch({ kind: 'pop' });
      // The router's clock: a held hold-capable button's hold, then the held D-pad's menu repeat.
      for (const effect of inputRouter.tick(routeCtx())) applyRouterEffect(effect);
      // bt-12 B: the tactical shell's playback on the frame clock; the "Still there?" countdown on
      // the server-time estimate (the deadline is a server epoch instant; a batch-driven countdown
      // would freeze between batches, R5). Its first second is announced below, after the transitions.
      tacticsBattle?.tick();
      // ts-6b-7.3: the results that waited for the playback take the frame once it drains (the
      // switch's `syncStack` starts the outcome edge: A's grace, the auto-advance).
      if (resultsAwaitDrain !== null && tacticsBattle?.playing !== true) refreshBattle();
      const serverNow = serverClock.now(performance.now());
      const countdownSaid = pumpStillThere(serverNow);
      pumpClock(serverNow);
      pumpCareReadiness(now);
      // the ONE announcement edge and the ONE focus return, at the TOP
      // of the frame so a recurring throw further down cannot silence the region.
      pumpAnnouncements({
        now,
        topOverlay,
        countdownSaid,
        // Only a close that itself left focus adrift (judged at its sync), still adrift: never a chip.
        returnFocus: () => {
          if (closeLeftFocusAdrift && focusAdrift()) worldCanvasEl?.focus();
        },
      });
      // The privacy step (shell/account.ts): the ticking deletion countdown, ABOVE the render path
      // on purpose — a recurring throw below is swallowed by this frame's catch, and a frozen legal
      // deadline is worse than a blank one.
      pumpPrivacyCountdown({ renderPrivacyCountdown });
      // The world step (shell/movement.ts): drain, the cadence sender's sends, resolve, latch,
      // camera, draw and the frame sample.
      stepWorldFrame(now);
      // Positioned via renderer.screenFor — the exact camera offset + stageScale the stage
      // applied THIS frame.
      const { chip, pending } = paintPrompt();
      // The live hint bar (ctl-13): the top context's buttons with their live keycaps, and the
      // request banner while the bare world shows. The view writes only what changed.
      const notices = buildNotices(noticeInput());
      const atWorld = contextStack.length === 1 && contextStack[0].kind === 'world';
      const bannerRequest = atWorld ? notices.find((n) => n.kind === 'request') : undefined;
      // The page's own keyboard shows its own buttons, and the frame's do nothing while it is open.
      hintBarView?.render(
        padKeyboard.isOpen() ? [] : hintChips(contextStack, chip, notices, pending),
        bannerRequest?.kind === 'request' ? requestLine(bannerRequest) : null,
      );
      lastFrameErrorMessage = null;
    } catch (err) {
      console.error('[frame] uncaught error', err);
      // Surface it too — tagged, deduped, total.
      let frameErrorMessage: string;
      try {
        frameErrorMessage = `frame: ${normalizeError('uncaught', err).message}`;
      } catch {
        frameErrorMessage = 'frame: [unstringifiable error]';
      }
      if (frameErrorMessage !== lastFrameErrorMessage) {
        lastFrameErrorMessage = frameErrorMessage;
        pushError('uncaught', frameErrorMessage);
      }
    } finally {
      requestAnimationFrame(frame); // always re-arm
    }
  };
  requestAnimationFrame(frame);
}

void main();
