// The other player screens: how each opens (the quest log, the Social frame and its panels, the
// trade session editor, How to Play, Controls, the greet-then-shop open) and how each follows the
// store (the Monsters and Inventory refreshes and the batch listeners below), with the state those
// screens keep. Only this module assigns that state. main.ts registers the refreshes and the
// listeners in its batch order and resets the trade-session state on a join and on a reconnect
// (`resetTradeSessionState`), the shop-open step on a reconnect (`stepShopOpen`) and the quest
// acknowledgement's baseline (`resetQuestAck`). `shell/commands.ts` reads the shop-open state,
// calls the opens from the commands, and notes and drops the awaited Trade
// (`notePendingTradeOpen`, `dropPendingTradeOpen`); `shell/interact.ts` and `shell/menu.ts` call
// the opens from the world port and the menu. main.ts and `shell/commands.ts` write through the
// owner functions at the end of the file. Its module scope creates the Social frame's chrome
// element, which it does not attach; it registers nothing, writes nothing to the document and
// resolves no string.

import { buildBoxViewModel, buildMonsterStats, buildPartyViewModel } from '../ui/boxModel';
import { blocksPlayerOpen, SOCIAL_FRAME, SOCIAL_PANELS, socialPanel } from '../ui/contextStack';
import { DIALOGUE_TREES } from '../ui/dialogueContent';
import { buildDialogueViewModel } from '../ui/dialogueModel';
import {
  evolutionNoticeKey,
  evolutionNoticeLabel,
  resolveEvolutionNoticeNames,
} from '../ui/evolutionNotice';
import type { SinkKind } from '../ui/feedbackPolicy';
import { buildHealViewModel, buildHealViewModelForLocation } from '../ui/healModel';
import { buildHelpViewModel } from '../ui/helpModel';
import { t as i18nT, tf } from '../ui/i18n/resolver';
import { buildLeaderboardViewModel } from '../ui/leaderboardModel';
import { canOpen, type OverlayId } from '../ui/overlayRegistry';
import { buildPvpChallengeViewModel } from '../ui/pvpModel';
import { buildQuestLogViewModel } from '../ui/questLogModel';
import { buildRaisingViewModel } from '../ui/raisingModel';
import type { SocialFrameView, SocialPanelId, SocialTab } from '../ui/screens/types';
import { buildShopViewModel, buildShopViewModelForShop } from '../ui/shopModel';
import {
  type DismissPath,
  SHOP_OPEN_INITIAL,
  type ShopOpenEvent,
  shopOpenStep,
} from '../ui/shopOpenModel';
import { type QuestAckSnapshot, questAckSnapshot, questCompletionAck } from '../ui/statusModel';
import { closedSessionIds, openedSessionWith, ownSessions } from '../ui/tradeSessionModel';
import { commandPort } from './commandPort';
import { PARTY_SIZE, PARTY_SLOT_NONE } from './config';
import { route } from './feedback';
import {
  contextStack,
  type FrameOpen,
  frameOpenOf,
  openFrame,
  openSeated,
  panelShown,
  screenHost,
  shownOverlays,
  socialPanelView,
  syncStack,
  topSocialFrame,
  worldIsBare,
} from './frames';
import { held } from './inputState';
import { forgetClosedSession, forgetOpenedSessions, markSessionOpened } from './notices';
import {
  bindShop,
  bindSocialTab,
  bindTradeSession,
  boundHealLocationId,
  boundShopId,
  boundTradeSessionId,
  unbindTradeSession,
} from './screenContext';
import { conn, hydratedSinceReconnect, identity, sendGuarded, store } from './session';
import {
  boxView,
  controlsSavedLine,
  controlsView,
  dialogueView,
  evolutionNoticeBanner,
  healView,
  helpView,
  leaderboardView,
  pvpView,
  questLogView,
  raisingView,
  shopView,
  tradeSessionView,
  tradeView,
} from './views';

// The dialogue-dismiss / deferred shop-open state (ui/shopOpenModel.ts): whether a
// dismiss_dialogue is in flight, and the shop the greet-then-shop button will open on the
// first no-conversation batch — never inline. Stepped only through `stepShopOpen`.
export let shopOpen = SHOP_OPEN_INITIAL;
/** A face-to-face Trade whose `open_trade_session` was sent and whose row has not arrived yet: the
 *  editor opens when it does. Dropped on a rejection, on a reconnect and after `TRADE_OPEN_WAIT_MS`. */
export let pendingTradeOpen: { readonly partner: string; readonly atMs: number } | null = null;
const TRADE_OPEN_WAIT_MS = 10_000;
/** The player's session ids at the last batch of a live link, the baseline a closed session is
 *  found against; null until this connection's first batch. */
let knownSessionIds: ReadonlySet<bigint> | null = null;

/** Forget every trade-session fact of the previous connection or identity. */
export function resetTradeSessionState(): void {
  unbindTradeSession();
  forgetOpenedSessions();
  pendingTradeOpen = null;
  knownSessionIds = null;
}

// ONE OPEN PATH PER OVERLAY: each openX() below is the single build-VM-and-show body for
// its overlay, called by the menu (an accelerator opens through the menu), and each shows through
// `openFrame`, which pushes the frame first (so-2). Trade, pvp and leaderboard share
// `openSocial` (and the world request sheet's View row, ctl-13), whose build-and-show bodies are
// `showSocialPanel`'s. The view contract is non-uniform (dialogue/questLog/heal expose render()
// with no show(); pvp takes refresh(vm, forceVisible)), so these are per-id thunks, never a
// generic view.show().

export function openQuestLog(): void {
  openFrame(
    'questLogView',
    frameOpenOf(() => questLogView),
    () => questLogView?.render(buildQuestLogViewModel(store.ownQuests(identity))),
  );
}

// The Social frame (CTL8S.3): ONE frame over the trade, pvp and leaderboard overlays, which are
// its panels, one shown at a time. `openSocial` is its single open path; the frame's adapter
// switches the shown panel through the view it is lent (`socialFrameView.show`).

/** The Social frame's shared chrome: empty until ctl-8d paints its tab strip. */
const socialChrome = document.createElement('div');

/** Show one Social panel alone, with the chrome in it; nothing for a panel already shown (its
 *  batch listener, or for the Trades root the Social screen's `observe`, keeps it live). The panel
 *  is rendered and shown BEFORE the others hide, so the a11y layer closes the old one as a covered
 *  dialog and focus never bounces through the frame beneath. A render that throws before its panel
 *  shows leaves the old panel up; one that throws after (pvp shows first) still leaves that panel
 *  alone on screen. */
function showSocialPanel(panel: SocialPanelId): void {
  if (panelShown(panel)) return;
  try {
    switch (panel) {
      case 'tradeView':
        tradeView?.show();
        break;
      case 'pvpView':
        // forceVisible=true: the player asked for it — stay up even with no live challenge.
        pvpView?.refresh(
          buildPvpChallengeViewModel(store.allChallenges(), identity, store.allPlayers()),
          true,
        );
        break;
      case 'leaderboardView':
        leaderboardView?.render(
          buildLeaderboardViewModel(store.allProfiles(), identity, store.profilesVersion()),
        );
        leaderboardView?.show();
        break;
      default:
        panel satisfies never;
    }
  } finally {
    if (panelShown(panel)) {
      socialPanelView(panel)?.hostChrome(socialChrome);
      for (const other of SOCIAL_PANELS) if (other !== panel) hidePanel(other);
    }
  }
}

/** Hide a shown Social panel through its own hide path. */
function hidePanel(panel: SocialPanelId): void {
  if (panelShown(panel)) socialPanelView(panel)?.hide();
}

/** The Social frame's open registration: shown while any panel shows, closed by hiding the shown
 *  panels, lent the composite view. */
const socialOpen: FrameOpen = {
  probe: () => SOCIAL_PANELS.some(panelShown),
  hide: () => {
    for (const panel of SOCIAL_PANELS) hidePanel(panel);
  },
  view: () => socialFrameView,
};

/** What the Social frame's adapter paints: its three panel views and the panel switch. */
const socialFrameView: SocialFrameView = {
  get trades() {
    return tradeView;
  },
  get challenges() {
    return pvpView;
  },
  get rankings() {
    return leaderboardView;
  },
  chrome: socialChrome,
  show(panel) {
    // Only the top frame switches its panel: under a covering frame the switch would open a
    // dialog beneath it. The stack is fresh here: every paint follows a sync.
    if (topSocialFrame() !== undefined) showSocialPanel(panel);
  },
};

/** The ONE open path of the Social frame: bind the requested tab, push the frame, show its panel
 *  and seat its adapter, so a screen that picks its own tab paints it at the open. */
export function openSocial(tab: SocialTab | null): void {
  bindSocialTab(tab);
  openSeated(SOCIAL_FRAME, socialOpen, () => showSocialPanel(socialPanel(tab)));
}

/** Open the trade session editor on `sessionId`: bind the session, push the frame and seat its
 *  adapter, so the editor paints at the open. Nothing opens for a session the player is not in.
 *  The editor opens above the main menu and above the Social frame (a Trades row opens it; B goes
 *  back to the row), so neither blocks it; every other overlay does. */
export function openTradeEditor(sessionId: bigint): void {
  const sessions = ownSessions(store.allTradeSessions(), identity);
  if (!sessions.some((session) => session.sessionId === sessionId)) return;
  const beneath: readonly OverlayId[] = ['menuView', ...SOCIAL_PANELS];
  const blocking = shownOverlays().filter((id) => !beneath.includes(id));
  if (canOpen('tradeSessionView', blocking).kind !== 'allow') return;
  held.clear(); // the opening keypress must not leave a held movement key latched
  bindTradeSession(sessionId);
  openSeated(
    'tradeSessionView',
    frameOpenOf(() => tradeSessionView),
    () => tradeSessionView?.show(),
  );
  // Opened: on this client the session stops being a waiting request.
  if (tradeSessionView?.visible === true) markSessionOpened(sessionId);
}

/** The editor's Close button: its frame closes through the stack; the session stays open. */
export function closeTradeEditor(): void {
  syncStack();
  const top = contextStack[contextStack.length - 1];
  if (top.kind === 'screen' && top.id === 'tradeSessionView') {
    void commandPort.dispatch({ kind: 'pop' });
  } else if (tradeSessionView?.visible === true) {
    // Under another frame: the view hides and the sync takes its frame off the stack.
    tradeSessionView.hide();
    syncStack();
  }
}

/** How to Play (uif-14): catalog copy bound in the active locale at each open; seated at the open,
 *  so its tab bar paints then. Its push closes a world sheet, so the sheet is closed first. */
export function openHelp(): void {
  screenHost.closeSheet();
  openSeated(
    'helpView',
    frameOpenOf(() => helpView),
    () => {
      helpView?.render(buildHelpViewModel());
      helpView?.show();
    },
  );
}

/** Controls: seated at the open, so its rows paint then and not at the first button. */
export function openControls(): void {
  openSeated(
    'controlsView',
    frameOpenOf(() => controlsView),
    () => controlsView?.show(),
  );
}

export const tradeOpenExpired = (pending: { readonly atMs: number }): boolean =>
  performance.now() - pending.atMs > TRADE_OPEN_WAIT_MS;

// A Controls outcome on its policy channel (the toast); an unsaved change says so, through the
// view module's `savedLine` (taken with the lazily loaded view at boot).
export const toastControls = (kind: SinkKind, text: string, saved = true): void => {
  route(kind, controlsSavedLine?.(text, saved) ?? text);
};

// --- box/party view: refresh on batch when visible ---------------
export function refreshBox(): void {
  if (!boxView?.visible || identity === '') return;
  const monsters = store.ownMonsters(identity);
  const speciesMap = store.speciesMap();
  // The same authored-edge set feeds both lists, so a boxed monster and a party
  // monster badge identically (the badge is computed in boxModel's shared toCard).
  const paths = [...store.evolutionPaths()];
  boxView.refresh(
    buildPartyViewModel(monsters, speciesMap, PARTY_SIZE, paths),
    buildBoxViewModel(monsters, speciesMap, PARTY_SLOT_NONE, paths),
    buildMonsterStats(monsters),
  );
}

// --- raising/inventory view: refresh on batch when visible -------
// MUST be total (never throw): defense-in-depth — store.flushBatch has per-listener
// try/catch since M10.5d, but a throwing function here signals a logic bug.
export function refreshRaising(): void {
  if (!raisingView?.visible || identity === '') return;
  const monsters = store.ownMonsters(identity);
  const inventory = store.ownInventory(identity);
  const itemDefs = store.itemDefs();
  raisingView.refresh(buildRaisingViewModel(monsters, inventory, itemDefs));
}

// --- dialogue dismiss + deferred shop open (ui/shopOpenModel.ts) ----------------------
export function stepShopOpen(event: ShopOpenEvent): void {
  const next = shopOpenStep(shopOpen, event);
  shopOpen = next.state;
  switch (next.effect?.kind) {
    case undefined:
      break;
    case 'sendDismiss':
      sendDismiss(next.effect.path);
      break;
    case 'openShop':
      openPendingShop(next.effect.shopId);
      break;
    default:
      next.effect satisfies never;
  }
}

/** Send dismiss_dialogue. `delivered` turns true only once a reducer promise exists, so a
 *  frozen link or a missing live handle reports `dismissNotSent` and leaves no in-flight flag
 *  behind (B8). The rejection rethrows, keeping sendGuarded the single status reporter. */
function sendDismiss(path: DismissPath): void {
  let delivered = false;
  void sendGuarded('dismiss', () => {
    const p = conn?.live()?.reducers.dismissDialogue({});
    if (p === undefined) return undefined;
    delivered = true;
    return p.catch((err: unknown) => {
      stepShopOpen({ kind: 'dismissRejected', path });
      throw err;
    });
  });
  if (!delivered) stepShopOpen({ kind: 'dismissNotSent', path });
}

/** The greet-then-shop open, on the first no-conversation batch. Dropped, never retained, when
 *  a battle, its outcome or another frame holds the screen (a battle that began during the
 *  dismiss round-trip must not get a shop stacked over it). */
function openPendingShop(shopId: number): void {
  // Re-sync first: a battle or outcome this batch's earlier listeners showed must block.
  syncStack();
  if (blocksPlayerOpen(contextStack)) return;
  bindShop(shopId);
  openFrame(
    'shopView',
    frameOpenOf(() => shopView),
    () => {
      shopView?.render(
        buildShopViewModelForShop(
          shopId,
          store.allShops(),
          store.allShopItems(),
          store.itemDefs(),
          store.ownInventory(identity),
          store.ownWallet(identity),
        ),
      );
      shopView?.show();
    },
  );
}

// --- M12d: dialogue / quest log / heal views --------------------------
// All 3 MUST be total (never throw): defense-in-depth (store.flushBatch has per-listener try/catch since M10.5d).
export function paintDialogue(): void {
  try {
    const conv = store.ownConversation(identity);
    // A server-pushed conversation has already closed every player screen (reconcileStack).
    // e-4 guard (M13.5e): build npcsMap only when a conversation is open.
    // allNpcs() is O(n) — doing it on every batch is wasteful during normal play.
    // Reconnect-ordering assumption: NPC content rows arrive in the same batch as (or
    // before) the conversation row, so an active conv always finds its NPC in the map.
    // If ordering regresses, buildDialogueViewModel returns null → view hides safely.
    const allNpcs = conv !== undefined ? store.allNpcs() : [];
    const npcsMap = new Map(allNpcs.map((n) => [n.entityId, n]));
    const dialogueVm = buildDialogueViewModel(conv, npcsMap, DIALOGUE_TREES);
    dialogueView?.render(dialogueVm);
    // A no-conversation batch ends the in-flight dismiss and consumes the pending shop open.
    // Not the reconnect self-heal: on_disconnect keeps the player_conversation row while
    // another connection of the identity is live, so onReconnect resets the step itself.
    stepShopOpen({ kind: 'batch', conversationPresent: conv !== undefined });
  } catch (err) {
    console.error('[M12d] dialogue batch listener error', err);
  }
}

export function refreshQuestLog(): void {
  // The quest log opens only when the player opens it; only refresh when already open.
  if (!questLogView?.visible) return;
  try {
    const quests = store.ownQuests(identity);
    questLogView.render(buildQuestLogViewModel(quests));
  } catch (err) {
    console.error('[M12d] questLog batch listener error', err);
  }
}

// qf-6 (QF6.4): the quest-completion acknowledgement — two consecutive batch snapshots compared
// by statusModel questCompletionAck (what counts as a completion, and why, is documented there).
// The baseline is taken only once hydrated and is dropped on reconnect.
let questAckBaseline: QuestAckSnapshot | undefined;
export function acknowledgeQuest(): void {
  try {
    const now = questAckSnapshot({
      ready: hydratedSinceReconnect && identity !== '',
      identity,
      quests: store.ownQuests(identity),
      wallet: store.ownWallet(identity),
      conversationOpen: store.ownConversation(identity) !== undefined,
    });
    const ack = questCompletionAck(questAckBaseline, now);
    questAckBaseline = now;
    if (ack === undefined) return;
    route(
      'quest-complete',
      ack.reward === null
        ? tf('quest.complete.done', { name: ack.name })
        : tf('quest.complete.reward', { name: ack.name, amount: ack.reward }),
    );
  } catch (err) {
    console.error('[qf-6] quest acknowledgement listener error', err);
  }
}

export function refreshHeal(): void {
  // Heal overlay is user-opened (A at a healer); only refresh when
  // already open. While bound, refresh
  // through the SAME bound-location selector the open used — never let a
  // batch silently widen a bound view to the all-locations default.
  if (!healView?.visible) return;
  try {
    const itemDefs = store.itemDefs();
    healView.render(
      boundHealLocationId !== null
        ? buildHealViewModelForLocation(boundHealLocationId, store.healLocations(), itemDefs)
        : buildHealViewModel(store.healLocations(), itemDefs),
    );
  } catch (err) {
    console.error('[M12d] heal batch listener error', err);
  }
}

// --- M13d: shop view batch listener -----------------------------------
// MUST be total (never throw): defense-in-depth (store.flushBatch has per-listener try/catch since M10.5d).
export function refreshShop(): void {
  if (!shopView?.visible || identity === '') return;
  try {
    // While bound to a shopkeeper's shop, refresh through
    // the bound-shop selector — a batch must never silently swap the visible
    // catalogue to the first-shop default. Unbound (defensive: the overlay now
    // only opens bound) keeps the first-shop default path unchanged.
    shopView.render(
      boundShopId !== null
        ? buildShopViewModelForShop(
            boundShopId,
            store.allShops(),
            store.allShopItems(),
            store.itemDefs(),
            store.ownInventory(identity),
            store.ownWallet(identity),
          )
        : buildShopViewModel(
            store.allShops(),
            store.allShopItems(),
            store.itemDefs(),
            store.ownInventory(identity),
            store.ownWallet(identity),
          ),
    );
  } catch (err) {
    console.error('[M13d] shop batch listener error', err);
  }
}

// --- trade sessions ---------------------------------------------
// A face-to-face Trade's editor opens when its row arrives; a session that left `my_trade_session`
// (executed, cancelled by either side, auto-cancelled, reaped) closes its editor and is announced
// once. Nothing here opens a frame for an INCOMING session. MUST be total (never throw).
export function followTradeSessions(): void {
  if (identity === '') return;
  try {
    // A dropped link empties the store before the reconnect resets this state: nothing is read as
    // closed across it, and the next baseline is the first batch of the new connection.
    if (conn === undefined || conn.linkFrozen()) {
      knownSessionIds = null;
      return;
    }
    const sessions = ownSessions(store.allTradeSessions(), identity);
    if (pendingTradeOpen !== null) {
      const opened = openedSessionWith(sessions, identity, pendingTradeOpen.partner);
      if (opened !== undefined || tradeOpenExpired(pendingTradeOpen)) {
        pendingTradeOpen = null;
        if (opened !== undefined && worldIsBare()) openTradeEditor(opened.sessionId);
      }
    }
    const closed =
      knownSessionIds === null ? [] : closedSessionIds(knownSessionIds, sessions, identity);
    knownSessionIds = new Set(sessions.map((session) => session.sessionId));
    if (closed.length === 0) return;
    for (const id of closed) forgetClosedSession(id);
    if (boundTradeSessionId !== null && closed.includes(boundTradeSessionId)) {
      unbindTradeSession();
      // The frame goes through the stack: the view hides and the sync pops it.
      if (tradeSessionView?.visible === true) {
        tradeSessionView.hide();
        syncStack();
      }
    }
    route('trade-cancelled', i18nT('tradeSession.notice.closed'));
  } catch (err) {
    console.error('[trade-session] batch listener error', err);
  }
}

// --- PvP challenge panel batch listener -----------------------
// Refreshes the Challenges panel while it shows (status/list changes). An incoming challenge opens
// nothing (ctl-13): it is a notice — the banner, the badges and Y. MUST be total (never throw).
export function refreshChallenges(): void {
  if (identity === '') return;
  try {
    const vm = buildPvpChallengeViewModel(store.allChallenges(), identity, store.allPlayers());
    if (pvpView?.visible) {
      // A shown panel only re-renders. What closes it is the stack's (a battle, a conversation),
      // never "another overlay is showing": the menu it was opened from is one.
      pvpView.refresh(vm, true);
    }
  } catch (err) {
    console.error('[pvpView] batch listener error', err);
  }
}

// --- leaderboard batch listener -----------------------------------
// Refresh-only-when-visible: ratings/W/L stay live while the
// board is open as profile rows update; a batch that writes no profile hands the view the
// object it already shows, so nothing is rebuilt. MUST be total (never throw): defense-in-depth
// (store.flushBatch has per-listener try/catch since M10.5d).
export function refreshLeaderboard(): void {
  if (!leaderboardView?.visible || identity === '') return;
  try {
    leaderboardView.render(
      buildLeaderboardViewModel(store.allProfiles(), identity, store.profilesVersion()),
    );
  } catch (err) {
    console.error('[leaderboard] batch listener error', err);
  }
}

// --- post-evolve reveal banner --------------
// The HEAD entry only: Vec order IS display order and the ack drains a PREFIX, so the head is
// the one reveal a `count: 1` ack may acknowledge. The `null` arm hides the banner once the
// queue drains — without it the last sentence would stay on screen and every further OK reject.
// The render argument now carries the entry's `key` alongside its `label`, so the
// banner's announce sink can edge-trigger on identity rather than on copy that a late species
// name would still be changing under it.
export function paintEvolutionNotice(): void {
  const head = store.ownEvolutionNotices(identity)[0];
  evolutionNoticeBanner?.render(
    head === undefined
      ? null
      : {
          key: evolutionNoticeKey(head),
          label: evolutionNoticeLabel(
            head,
            resolveEvolutionNoticeNames(
              head,
              store.ownMonsters(identity),
              (id) => store.species(id)?.name,
            ),
          ),
        },
  );
}

// --- owner functions: the writes main.ts and shell/commands.ts make ---------------------------

/** `dispatch` sent `open_trade_session` to `partner`: the trade-session listener waits for that
 *  session's row, for at most `TRADE_OPEN_WAIT_MS`. */
export function notePendingTradeOpen(partner: string): void {
  pendingTradeOpen = { partner, atMs: performance.now() };
}

/** The open sent to `partner` was refused: nothing waits for its row. Another partner's pending
 *  open stays. */
export function dropPendingTradeOpen(partner: string): void {
  if (pendingTradeOpen?.partner === partner) pendingTradeOpen = null;
}

/** A reconnect drops the quest-acknowledgement baseline: the next is the first hydrated batch of
 *  the new connection. */
export function resetQuestAck(): void {
  questAckBaseline = undefined;
}
