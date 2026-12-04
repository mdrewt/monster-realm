// monster-realm client — the integrated loop (M5a, folds in the M4c app wiring).
//
// Binds the tested pure cores into the live one-way flow:
//   server --(SDK rows)--> connection adapter --> AuthoritativeStore  (truth in)
//   input  --> Predictor (predict via the SAME wasm rule) + send intent reducers
//   batch-applied --> Predictor.reconcile (4-step against a coherent snapshot)
//   rAF    --> Predictor.drain --> WorldRenderer.render (own=predicted, remote=auth)
//
// The own character renders from its self-owned slide clock (fractional sub-tile)
// and remotes from the interpolation buffer (now − interpDelay), via RenderResolver.
// A DEV `window.__game()` snapshot lets the M5 two-window e2e
// assert on STATE (predicted vs authoritative tiles, presence, the zone map), never
// pixels.

import { Identity } from 'spacetimedb';
// client-wasm (built `wasm-pack build client-wasm --target bundler`; resolved by
// vite-plugin-wasm, awaited at module top level — see vite.config.ts / server.fs.allow). Imported
// here, second, for that await: the instantiation starts before the rest of the graph evaluates,
// and the wasm-ready mark (`shell/config.ts`) is taken once it settles.
import '../../client-wasm/pkg/client_wasm.js';
import { browserStorage } from './input/bindingStore';
import { PointerSource } from './input/pointerSource';
import { BUILD_INFO, formatBuildStamp } from './net/buildInfo';
import { connect } from './net/connection';
import { createOidcClient } from './net/oidc';
import type { ProtocolMismatch } from './net/protocolCheck';
import type { StoreTradeSessionOffer } from './net/store';
import { describeScope, INITIAL_SCOPE } from './net/worldScope';
import { createIdTokenTicketSource, worldNameFor } from './net/worldTicket';
import { resolveTelemetryConfig } from './observability/config';
import { loadOtelSdk, startClientTelemetry } from './observability/telemetry';
import type { PostStackToggles } from './render/postStack';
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
  pumpPrivacyCountdown,
  recomputeExportAssembly,
  renderClaim,
  repaintOwnName,
} from './shell/account';
import {
  deployPanel,
  feedServerClock,
  installBattlePort,
  mountBattleFrame,
  pumpClock,
  pumpStillThere,
  refreshBattle,
  resultsAwaitDrain,
  resultsPanel,
  serverClock,
  tacticsBattle,
} from './shell/battleFrame';
import { installCommandPort } from './shell/commandPort';
import { applyStack, clearCareInFlight, dispatch } from './shell/commands';
import {
  ACCOUNT_REQUIRED,
  DB,
  DESKTOP_SHELL,
  OIDC_ISSUER,
  OPERATED_BY_US,
  PARTY_SLOT_NONE,
  PROTOCOL_VERSION,
  QUEUE_CAP,
  SIGN_IN_MODE,
  STEP_MS,
  sendLogger,
  TARGET_KIND,
  URI,
  WASM_READY_MS,
  WORLD_FINGERPRINT,
} from './shell/config';
import {
  announceNow,
  eventRing,
  installHintHost,
  mountFeedback,
  pumpAnnouncements,
  pushError,
  reportError,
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
  releaseAllInput,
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
  menuState,
  renderMenu,
  showSignInGate,
  signInGateView,
} from './shell/menu';
import {
  adoptRenderer,
  adoptTelemetry,
  jump,
  lastRendered,
  moveRejectCount,
  moveSendCount,
  owed,
  predictor,
  rawMap,
  reconcileFromStore,
  renderer,
  resetPredictionState,
  revealWorldAfterScopeEdge,
  sawFractionalOwnMotion,
  setRawMapZoneForTest,
  step,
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
  ready,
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
  menuView,
  mountViews,
  profileView,
  pvpView,
  raisingView,
  shopView,
  tradeSessionView,
  tradeView,
} from './shell/views';
import { activeUnitOf } from './tactics/wasm';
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
import { ownSessions } from './ui/tradeSessionModel';

// negotiate the boot locale once, before any consumer.
const LOCALE = negotiateLocale(
  [...new URLSearchParams(window.location.search).getAll('locale'), ...navigator.languages],
  Object.keys(CATALOGS),
);
setLocale(LOCALE);
document.documentElement.lang = LOCALE;
document.documentElement.dir = isRtl(LOCALE) ? 'rtl' : 'ltr';

// module-scope resolve (F-3 pattern); jitter injected so the resolver stays pure (AM12). The
// target kind decides first: only an `official` or `test` target can resolve enabled.
const TELEMETRY_CONFIG = resolveTelemetryConfig(
  {
    endpoint: import.meta.env.VITE_MR_OTLP_ENDPOINT as string | undefined,
    intervalMs: import.meta.env.VITE_MR_OTLP_INTERVAL_MS as string | undefined,
  },
  import.meta.env.DEV,
  Math.random(),
  TARGET_KIND,
);
// A single-player world or a friends server checks the player's account itself, from a one-use
// ticket this client gets for it (net/worldTicket.ts). A page in a browser gets that ticket by
// signing in to the account service, and only where the build names the service for worlds:
// WORLD_TICKET_ISSUER is the one read of that value, and the sign-in and the ticket route both
// use it. The desktop shell's page holds no login token, so it builds no source. With no source,
// or no name this page authenticated the server by (`worldNameFor` names only a `local` or
// `private` target), `connect` gets no `world`: it joins as it would a server that checks
// nothing, and the module's answer is shown.
const WORLD_TICKET_ISSUER = DESKTOP_SHELL
  ? ''
  : ((import.meta.env.VITE_MR_WORLD_TICKET_ISSUER as string | undefined) ?? '');
const WORLD_NAME = worldNameFor({
  kind: TARGET_KIND,
  uri: URI,
  db: DB,
  fingerprint: WORLD_FINGERPRINT,
});
const WORLD_ACCESS = (() => {
  if (WORLD_TICKET_ISSUER === '' || WORLD_NAME === undefined) return undefined;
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

// Both gates go down once the player has joined: the own player row is in the store
// (shell/menu.ts).
store.onBatchApplied(lowerGateOnJoin);

/** The catalogued line for a server this client cannot speak to: it says which side must update.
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

window.addEventListener('blur', releaseAllInput);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') releaseAllInput();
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

// --- DEV introspection hook (e2e asserts on this STATE; world-art.spec.ts adds pixels) --
function snapshot() {
  const own = store.ownCharacter(identity);
  const pred = predictor.predicted;
  return {
    ready,
    identity,
    stepMs: STEP_MS,
    queueCap: QUEUE_CAP,
    map: rawMap,
    presenceCount: store.playerCount,
    ownEntityId: store.ownEntityId(identity)?.toString() ?? null,
    ownPredictedTile: pred ? { x: pred.pos.x, y: pred.pos.y } : null,
    ownAuthTile: own ? { x: own.row.tileX, y: own.row.tileY } : null,
    // The own row's sync columns as last applied: its zone, the published queue and the ack.
    ownSync: own
      ? {
          zoneId: own.row.zoneId,
          moveQueue: own.row.moveQueue,
          ackedSeq: own.row.ackedSeq.toString(),
        }
      : null,
    sawFractionalOwnMotion,
    moveSendCount,
    moveRejectCount,
    characters: [...store.characters()].map((c) => ({
      entityId: c.row.entityId.toString(),
      zoneId: c.row.zoneId,
      tileX: c.row.tileX,
      tileY: c.row.tileY,
      facing: c.row.facing,
      action: c.row.action,
      // The interpolation ring, oldest first: one entry per position the character has held.
      history: c.snapshots.map((s) => ({ x: s.tileX, y: s.tileY })),
    })),
    rendered: lastRendered.map((e) => ({ entityId: e.entityId.toString(), x: e.x, y: e.y })),
    monsterCount: store.monsterCount,
    battleCount: store.battleCount,
    ownMonsters: store.ownMonsters(identity).map((m) => ({
      monsterId: m.monsterId.toString(),
      speciesId: m.speciesId,
      nickname: m.nickname,
      level: m.level,
      partySlot: m.partySlot,
    })),
    inventoryRowCount: store.inventoryRowCount,
    ownInventory: store.ownInventory(identity).map((i) => ({
      invId: i.invId.toString(),
      itemId: i.itemId,
      count: i.count,
    })),
    // The context stack, base-first and base included (above the base = length > 1). Read
    // as last synced, never synced here, so a read cannot stand in for a missing sync point.
    stack: [...contextStack],
    // The main menu's active entry key while it is open (under a child too), else null.
    navActive: menuView?.visible ? menuState.nav.item : null,
    // The source-to-CSS scale the renderer holds, measured through its own transform (uif-2).
    stageScale:
      renderer === undefined
        ? null
        : renderer.screenFor({ x: 1, y: 0 }).x - renderer.screenFor({ x: 0, y: 0 }).x,
    ongoingBattle: (() => {
      const b = store.ongoingBattle(identity);
      if (!b) return null;
      return { battleId: b.battleId.toString(), outcome: b.outcome, turnNumber: b.turnNumber };
    })(),
    // The character query sets the live connection holds (worldScope.ts).
    worldScope: conn?.worldScope() ?? describeScope(INITIAL_SCOPE),
    step,
    jump,
    // The renderer's account of what it drew (terrain, decor, post stack), and a test
    // switch for the post stack's passes; the live game keeps every pass off (DECISIONS.md).
    // Called optionally: the main.*.test.ts shells stand a fake renderer in that lacks it.
    art: renderer?.describeArt?.() ?? null,
    setPostStack: (toggles: PostStackToggles) => renderer?.setPostStack({ toggles }),
    // 12.5c-5 proof-of-teeth hook: forcibly set rawMap to zone_map(zoneId) WITHOUT
    // the zone-switch protocol. Used by zoneSync.spec.ts to simulate "the client draws
    // zone 1 while the server holds its character in zone 0".
    // The reconcile listener then sees own.row.zoneId(0) !== rawMap.zone_id(1) and
    // calls switchZone(0), proving the state-based fix. NOT exposed via onOwnWarp or
    // switchZone; test-only. Never used in production paths.
    setRawMapZoneForTest,
  };
}

// Test hook exposing the trade-session reducers and reads for two-context e2e.
// Mirrors window.__game pattern. All BigInt values cross the page.evaluate boundary as
// strings; the hook converts them back to BigInt internally (BigInt cannot pass the
// structured-clone boundary used by Playwright evaluate).
//
// NOTE: this hook's shape is re-declared as MrTrade in client/e2e/trade-full.spec.ts.
// Both must be kept in sync manually — page.evaluate() crosses a structured-clone
// boundary that the type system cannot check across. See that file if you change any
// method signature or return shape here.
//
// NOTE: __game, __mrTrade, and __mrPvp are
// DEV-gated — the window assignments live inside `if (import.meta.env.DEV)` below, so
// production builds drop them. The guarantee is the minifier's dead-branch elimination
// after Vite's define-replacement of import.meta.env.DEV (NOT Rollup tree-shaking): a
// `vite build --minify false` bundle would retain the dead branch. Server-side identity
// authz still prevents privilege escalation (callers can only act as themselves).
/** One side of a session as the hook hands it across the evaluate boundary. */
interface MrSessionOffer {
  monsterIds: string[];
  items: { itemId: number; qty: number }[];
  currency: string;
}
const mrSessionOffer = (offer: StoreTradeSessionOffer): MrSessionOffer => ({
  monsterIds: offer.monsterIds.map((id) => id.toString()),
  items: offer.items.map((line) => ({ itemId: line.itemId, qty: line.qty })),
  currency: offer.currency.toString(),
});
const mrTradeHook = {
  allPlayers(): Array<{ identity: string; name: string }> {
    return store.allPlayers().map((p) => ({ identity: p.identity, name: p.name }));
  },
  // Ids, revisions and coin amounts cross as decimal strings.
  openTradeSession(partner: string): Promise<void> | undefined {
    return conn?.live()?.reducers.openTradeSession({ partner: new Identity(partner) });
  },
  setTradeOffer(
    sessionId: string,
    offer: { monsterIds: string[]; items: { itemId: number; qty: number }[]; currency: string },
  ): Promise<void> | undefined {
    return conn?.live()?.reducers.setTradeOffer({
      sessionId: BigInt(sessionId),
      monsterIds: offer.monsterIds.map(BigInt),
      items: offer.items,
      currency: BigInt(offer.currency),
    });
  },
  confirmTradeSession(sessionId: string, revision: string): Promise<void> | undefined {
    return conn?.live()?.reducers.confirmTradeSession({
      sessionId: BigInt(sessionId),
      revision: BigInt(revision),
    });
  },
  cancelTradeSession(sessionId: string): Promise<void> | undefined {
    return conn?.live()?.reducers.cancelTradeSession({ sessionId: BigInt(sessionId) });
  },
  mySessions(): Array<{
    sessionId: string;
    opener: string;
    partner: string;
    revision: string;
    openerConfirmed: boolean;
    partnerConfirmed: boolean;
    openerOffer: MrSessionOffer;
    partnerOffer: MrSessionOffer;
  }> {
    return ownSessions(store.allTradeSessions(), identity).map((session) => ({
      sessionId: session.sessionId.toString(),
      opener: session.opener,
      partner: session.partner,
      revision: session.revision.toString(),
      openerConfirmed: session.openerConfirmed,
      partnerConfirmed: session.partnerConfirmed,
      openerOffer: mrSessionOffer(session.openerOffer),
      partnerOffer: mrSessionOffer(session.partnerOffer),
    }));
  },
};

// Test hook exposing PvP challenge/battle reducers + subscription reads for
// two-context e2e. Mirrors window.__mrTrade. All BigInt values cross the page.evaluate
// boundary as strings; the hook converts them back to BigInt internally (BigInt cannot
// pass the structured-clone boundary used by Playwright evaluate).
//
// NOTE: this hook's shape is re-declared as MrPvp in client/e2e/pvp-full.spec.ts.
// Both must be kept in sync manually — page.evaluate() crosses a structured-clone
// boundary that the type system cannot check across. See that file if you change any
// method signature or return shape here.
//
// NOTE: like __game and __mrTrade, this hook is DEV-gated
// — the window assignment below only exists when import.meta.env.DEV is true, and
// the dead branch is dropped by the minifier in a default `vite build` (a
// `--minify false` build would retain it; server-side ctx.sender authz still holds).
const mrPvpHook = {
  challengePvp(targetHex: string, partyIds: string[]): Promise<void> | undefined {
    return conn?.live()?.reducers.challengePvp({
      target: new Identity(targetHex),
      partyIds: partyIds.map(BigInt),
    });
  },
  acceptChallenge(challengeId: string, partyIds: string[]): Promise<void> | undefined {
    return conn?.live()?.reducers.acceptChallenge({
      challengeId: BigInt(challengeId),
      partyIds: partyIds.map(BigInt),
    });
  },
  declineChallenge(challengeId: string): Promise<void> | undefined {
    return conn?.live()?.reducers.declineChallenge({ challengeId: BigInt(challengeId) });
  },
  cancelChallenge(challengeId: string): Promise<void> | undefined {
    return conn?.live()?.reducers.cancelChallenge({ challengeId: BigInt(challengeId) });
  },
  // bt-16: `submitPvpAction` left the hook with the cutover — every live battle is tactical and
  // `submit_pvp_action` is no longer a reducer (bt-17); the e2e drives turns by virtual buttons.
  allChallenges(): Array<{
    challengeId: string;
    challenger: string;
    target: string;
    status: string;
  }> {
    return store.allChallenges().map((c) => ({
      challengeId: c.challengeId.toString(),
      challenger: c.challenger,
      target: c.target,
      status: c.status,
    }));
  },
  allPlayers(): Array<{ identity: string; name: string }> {
    return store.allPlayers().map((p) => ({ identity: p.identity, name: p.name }));
  },
  // bt-15 (BT15.4): every `battle_challenge` row as the SDK cache holds it, with the format the
  // server derived from the committed party's length — the e2e's oracle for the party-size pick.
  challengeFormats(): Array<{
    challengeId: string;
    challenger: string;
    target: string;
    format: number;
  }> {
    const live = conn?.live();
    if (live === undefined) return [];
    return [...live.db.battleChallenge.iter()].map((c) => ({
      challengeId: c.challengeId.toString(),
      challenger: c.challenger.toHexString(),
      target: c.target.toHexString(),
      format: c.format,
    }));
  },
  // BOTH-SIDES battle read: store.battle(id) hits the by-id map directly and exposes BOTH
  // sides' internals to a test driver — which the production path deliberately never does
  // (it reads only the local player's own row, via the either-role accessors, and sees the
  // opponent only through the view model). Returns null when the battle is absent (not yet
  // arrived or GC'd). activeSkillIds are the ACTIVE monster's known skill ids for each
  // side, so either page can pick a legal skill for its role.
  // An EMPTY activeSkillIds array means the side has no monster at its active index: the
  // opponent's side of a PvP battle while it is Deploying (schema.rs `my_battle` delivers it
  // empty), else an abnormal server state; callers must not submit an action built from it.
  // bt-16: `hp` is the active monster's HP as the ANCHOR mirrors it (tactics.rs `mirror_hp`),
  // -1 without an active monster — the e2e's oracle that a mid-battle anchor update (a
  // delete + insert pair on the view) reached this client and kept the row. `teamSize` is the
  // side's team length as the store holds it (0 for that hidden Deploying side).
  battleById(battleId: string): {
    battleId: string;
    outcome: string;
    turnNumber: number;
    sideA: { active: number; activeSkillIds: number[]; hp: number; teamSize: number };
    sideB: { active: number; activeSkillIds: number[]; hp: number; teamSize: number };
  } | null {
    const b = store.battle(BigInt(battleId));
    if (!b) return null;
    return {
      battleId: b.battleId.toString(),
      outcome: b.outcome,
      turnNumber: b.turnNumber,
      sideA: {
        active: b.sideA.active,
        activeSkillIds: [...(b.sideA.team[b.sideA.active]?.knownSkillIds ?? [])],
        hp: b.sideA.team[b.sideA.active]?.currentHp ?? -1,
        teamSize: b.sideA.team.length,
      },
      sideB: {
        active: b.sideB.active,
        activeSkillIds: [...(b.sideB.team[b.sideB.active]?.knownSkillIds ?? [])],
        hp: b.sideB.team[b.sideB.active]?.currentHp ?? -1,
        teamSize: b.sideB.team.length,
      },
    };
  },
};

// bt-12 (BT12.5): the tactical e2e's READ-ONLY hook — the local player's tactical battle as the store
// holds it (the rows the player's own views carry: never a seed, never the opponent's plan) and the
// own monsters' HP. No reducer reaches through it; every battle action in the e2e is a virtual
// button. bt-15 (BT15.4) adds the secrecy oracles: the raw SDK-cache rows of the two owner-only
// views, a row-callback probe over them, the transcript's tags and an ad-hoc subscription probe
// (the server's refusal of a private table) — reads and observers only. Fingerprinted by
// scripts/verify-build-hooks.mjs beside the other three.
/** bt-15 (BT15.4): the e2e's row probe — every myBattleDeploy / myBattleQueue callback since arming. */
let rowProbeState: {
  readonly counts: { deploy: number; queue: number };
  readonly off: () => void;
} | null = null;
const mrTacticsHook = {
  battle(): null | {
    battleId: string;
    phase: string;
    kind: string;
    format: number;
    strikes: { A: number; B: number };
    round: number;
    turnIdx: number;
    initiative: number[];
    activeUnitId: number | null;
    turnState: 'NotActive' | 'Waiting' | 'Advancing';
    owner: 'deploy' | 'tactical' | 'results' | null;
    events: number;
    deadlineMs: string | null;
    units: {
      unitId: number;
      side: 'A' | 'B';
      mine: boolean;
      x: number;
      y: number;
      curHp: number;
      maxHp: number;
      state: string;
    }[];
  } {
    const raw = store.latestPlayerBattle(identity);
    const row = raw === undefined ? undefined : store.tacticalBattle(raw.battleId);
    if (row === undefined) return null;
    const clocks = store.battleClocks(row.battleId);
    const clock = clocks.find((c) => c.player === identity);
    const strikesOf = (side: 'A' | 'B'): number =>
      clocks.find((c) => c.side === side)?.autopassCount ?? 0;
    return {
      battleId: String(row.battleId),
      phase: row.phase,
      kind: row.kind,
      format: row.format,
      strikes: { A: strikesOf('A'), B: strikesOf('B') },
      round: row.round,
      turnIdx: row.turnIdx,
      initiative: [...row.initiative],
      activeUnitId: activeUnitOf(row.turnState, row.initiative, row.turnIdx),
      turnState: row.turnState.kind,
      owner:
        tacticsBattle?.visible === true
          ? 'tactical'
          : deployPanel?.visible === true
            ? 'deploy'
            : resultsPanel?.visible === true
              ? 'results'
              : null,
      events: store.battleEvents(row.battleId).length,
      deadlineMs: clock?.deadlineMs == null ? null : String(clock.deadlineMs),
      units: store.battleUnits(row.battleId).map((u) => ({
        unitId: u.unitId,
        side: u.row.side,
        mine: u.owner === identity,
        x: u.row.pos.x,
        y: u.row.pos.y,
        curHp: u.row.cur_hp,
        maxHp: u.row.stats.hp,
        state: u.row.state,
      })),
    };
  },
  /** The raw SDK-cache rows of the two owner-only views (what the subscription delivered). */
  secrecy(): {
    me: string;
    deploys: { owner: string; locked: boolean; picks: number }[];
    queues: { owner: string; unitId: number }[];
  } {
    const live = conn?.live();
    if (live === undefined) throw new Error('secrecy: no live connection');
    return {
      me: identity,
      deploys: [...live.db.myBattleDeploy.iter()].map((d) => ({
        owner: d.owner.toHexString(),
        locked: d.locked,
        picks: d.picks.length,
      })),
      queues: [...live.db.myBattleQueue.iter()].map((q) => ({
        owner: q.owner.toHexString(),
        unitId: q.unitId,
      })),
    };
  },
  /** Starts (or restarts) counting every insert / delete callback on the two owner-only views. */
  armRowProbe(): void {
    const live = conn?.live();
    if (live === undefined) throw new Error('armRowProbe: no live connection');
    rowProbeState?.off();
    const counts = { deploy: 0, queue: 0 };
    const deploy = (): void => {
      counts.deploy += 1;
    };
    const queue = (): void => {
      counts.queue += 1;
    };
    live.db.myBattleDeploy.onInsert(deploy);
    live.db.myBattleDeploy.onDelete(deploy);
    live.db.myBattleQueue.onInsert(queue);
    live.db.myBattleQueue.onDelete(queue);
    rowProbeState = {
      counts,
      off: () => {
        live.db.myBattleDeploy.removeOnInsert(deploy);
        live.db.myBattleDeploy.removeOnDelete(deploy);
        live.db.myBattleQueue.removeOnInsert(queue);
        live.db.myBattleQueue.removeOnDelete(queue);
      },
    };
  },
  rowProbe(): { deploy: number; queue: number } {
    if (rowProbeState === null) throw new Error('rowProbe: not armed');
    return { ...rowProbeState.counts };
  },
  /** The transcript's tags in order: each event's unit (when it names one) and, for BattleEnd, how. */
  eventTags(): { tag: string; unit: number | null; how: string | null }[] {
    const raw = store.latestPlayerBattle(identity);
    if (raw === undefined) return [];
    return store.battleEvents(raw.battleId).map((e) => {
      const p = e.payload as { tag: string; value?: unknown };
      const v = (typeof p.value === 'object' && p.value !== null ? p.value : {}) as {
        unit?: unknown;
        how?: { tag?: unknown };
      };
      return {
        tag: p.tag,
        unit: typeof v.unit === 'number' ? v.unit : null,
        how: p.tag === 'BattleEnd' && typeof v.how?.tag === 'string' ? v.how.tag : null,
      };
    });
  },
  /** An ad-hoc subscription: 'applied' when the server accepts `sql`, 'error' when it refuses it
   *  (a private table). Settles on whichever fires first; nothing answers in 10 s → rejects. */
  probeSubscribe(sql: string): Promise<'applied' | 'error'> {
    const live = conn?.live();
    if (live === undefined) return Promise.reject(new Error('probeSubscribe: no live connection'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('probeSubscribe: no answer in 10 s')),
        10_000,
      );
      try {
        const handle = live
          .subscriptionBuilder()
          .onApplied(() => {
            clearTimeout(timer);
            // An applied probe (the positive control) is dropped again: the probe page keeps no
            // standing subscription of its own.
            handle.unsubscribe();
            resolve('applied');
          })
          .onError(() => {
            clearTimeout(timer);
            resolve('error');
          })
          .subscribe([sql]);
      } catch {
        clearTimeout(timer);
        resolve('error');
      }
    });
  },
  ownMonsters(): { monsterId: string; currentHp: number; maxHp: number; partySlot: number }[] {
    return store.ownMonsters(identity).map((m) => ({
      monsterId: String(m.monsterId),
      currentHp: m.currentHp,
      maxHp: m.statHp,
      partySlot: m.partySlot,
    }));
  },
};

// D-17.5-E: DEV-only test hooks. Only the window ASSIGNMENTS are gated —
// the hook consts above stay top-level (still referenced here, so no unused-var lint).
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
    await worldRenderer.init(mount, rawMap);
    // render/world.ts appends app.canvas to this same mount and puts
    // role="application"/tabindex="0" on it. It is out of this slice's touches:, so a
    // querySelector on the mount main.ts already holds is the only in-touches route.
    mountWorldCanvas(mount.querySelector('canvas'));
    // Touch on the canvas is the game's (styles.css: touch-action none), never a browser pan.
    worldCanvasEl?.classList.add('mr-world-canvas');
    installResizeHandler(worldRenderer, window); // fit the stage to the window + on resize
    mountViews({
      boxView: new BoxViewClass(mount, {
        onSetNickname: (monsterId, nickname) =>
          dispatch({ kind: 'setNickname', monsterId, nickname }),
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
    // the AUTHORITATIVE join veto lives in connection.ts's onApplied (G18), so these are UI-only.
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
      onDismissed: () => applyPrivacy({ kind: 'confirm-cancelled' }),
      // Where focus goes when a render refuses the focused control: the frame's Close.
      fallbackRow: () => profileView?.closeRow,
    };
    const privacySection = new PrivacyViewClass(privacyHandlers);
    mountViews({ privacyView: privacySection });
    // The session-lifecycle overlay (registry-external). Its actions drive
    // the pure sessionModel; a confirmed continue-anonymously routes to conn.continueAnonymously().
    const sessionHandlers: SessionViewHandlers = {
      onContinueRequested: () => applySession({ kind: 'continue-anonymously-requested' }),
      onContinueConfirmed: () =>
        applySession({
          kind: 'continue-anonymously-confirmed',
          hasLiveConnection: conn !== undefined && !conn.linkFrozen(),
        }),
      onConfirmCancelled: () => applySession({ kind: 'confirm-cancelled' }),
      onRetry: () =>
        applySession({
          kind: 'retry-requested',
          hasLiveConnection: conn !== undefined && !conn.linkFrozen(),
        }),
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
    name: 'Player',
    store,
    signIn: SIGN_IN_MODE,
    targetKind: TARGET_KIND,
    desktop: DESKTOP_SHELL,
    world: WORLD_ACCESS,
    onWorldGate: applyWorldGate,
    clientProtocol: PROTOCOL_VERSION,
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
        route('privacy-notice', i18nT('chrome.status.privateHostNotice'));
        markHostNoticeSeen(deviceStorage, URI, DB);
      }
      // A gate raised ahead of this snapshot shows now that the identity is known.
      showSignInGate();
    },
    // The store now holds the applied snapshot, so the reseed latch may resolve on this flush.
    onHydrated: () => {
      noteHydrated();
    },
    onReconnect: (id) => {
      // a rebuild can mint a NEW identity — refresh FIRST so every
      // identity-gated listener (and the connect event below) sees this connection's identity.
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
      // A reducer call issued on the dropped socket may never settle, so nothing sent on it
      // can still be owed on this one.
      owed.clear();
      // The stack closes what the reset drops (so-1): synced first, so an overlay shown since the
      // last sync is a frame too, then every frame `reconnectSweep` names is popped and closed
      // through its view's own hide path (`hideFrame`) — the menu and what it opened (a child may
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
    // The connection left a server it cannot speak to and builds no other one: the world hint
    // says which side must update, until reload. A session terminal is hidden too: on a refused
    // page its actions cannot do anything (`connected` is the one event that hides it).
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
    onSignInFailed: (reason) => {
      const gateUp = signInGateView() !== undefined;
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
      // skip this frame's held-key re-issue so the predictor never ghost-walks into a dead link.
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
      const serverNow = serverClock.now(Date.now());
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
      // The world step (shell/movement.ts): drain, re-issue, resolve, latch, camera, draw and
      // the frame sample.
      stepWorldFrame(now);
      // Positioned via renderer.screenFor — the exact camera offset + stageScale the stage
      // applied THIS frame.
      const { chip, pending } = paintPrompt();
      // The live hint bar (ctl-13): the top context's buttons with their live keycaps, and the
      // request banner while the bare world shows. The view writes only what changed.
      const notices = buildNotices(noticeInput());
      const atWorld = contextStack.length === 1 && contextStack[0].kind === 'world';
      const bannerRequest = atWorld ? notices.find((n) => n.kind === 'request') : undefined;
      hintBarView?.render(
        hintChips(contextStack, chip, notices, pending),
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
