// shell/commands — running one command: `dispatch`, its two refusals (a command the battle
// refuses, a shop quantity the reducer cannot carry), the outcome lines its care, shop and rename
// arms route, the line a conversation the server ended shows, and the stack move it applies
// (`applyStack`, which closes each frame a move drops through that frame's own path). Only this
// module touches the care in flight per monster: `dispatch` takes and releases a monster's slot,
// and `main()`'s reconnect path clears every slot through `clearCareInFlight`. `main.ts` installs
// `dispatch` and `applyStack` as the command port and runs the views' callbacks through `dispatch`;
// `shell/input.ts` runs the router's commands through `dispatch` and an accelerator's stack move
// through `applyStack`. Module scope declares the settled promise, the in-flight map and the
// three outcome sinks: at import it registers no listener, writes nothing to the document and
// resolves no catalog string.

import { Identity } from 'spacetimedb';
import { isAlreadyActing } from '../tactics/draft';
import { queueTooLate } from '../tactics/strings';
import { battleRefused, isBareBattle } from '../ui/battlePolicy';
import { resolvePartySlot } from '../ui/boxModel';
import type { OutcomeLine } from '../ui/boxView';
import { type CareOutcome, performCare } from '../ui/careAction';
import {
  contextStep,
  popToBase,
  popTop,
  type Stack,
  stackDiff,
  type UpperFrame,
} from '../ui/contextStack';
import type { SinkKind } from '../ui/feedbackPolicy';
import { t as i18nT, tf } from '../ui/i18n/resolver';
import type { Command } from '../ui/screens/types';
import { buyFeedback, sellFeedback, validShopQty } from '../ui/shopModel';
import { type ConversationEndReason, conversationEndReason } from '../ui/statusModel';
import { sessionWith } from '../ui/tradeSessionModel';
import { applyClaim, applyPrivacy, SIGN_IN_OFFER } from './account';
import { continueOutcome, tacticsBattle } from './battleFrame';
import { downloadBugBundle } from './bugReport';
import { PARTY_SIZE } from './config';
import { announceNow, paintToast, reportError, reportPaintError, route } from './feedback';
import { contextStack, hideFrame, overlayVerdict, syncStack, worldIsBare } from './frames';
import { eligibleChallengeIds, ownPartyIds } from './interact';
import { holdSignInGate, openMenu, signInGateView } from './menu';
import { markAnswered, releaseAnswered } from './notices';
import {
  dropPendingTradeOpen,
  notePendingTradeOpen,
  openHelp,
  openTradeEditor,
  shopOpen,
  stepShopOpen,
} from './screens';
import { conn, identity, liveReducers, privacyLinkLive, sendGuarded, store } from './session';
import { helpView } from './views';

// --- the screen-adapter seam (design §4, §12) ------------------------------------------
//
// The router hands the top frame's adapter (`screenHost.button`) every button but X, the main
// menu's own nav buttons and the D-pad, and the D-pad too when that adapter is nav-capable; its
// command, and every view callback, runs through ONE exhaustive `dispatch`. Stack commands compute
// the next stack and `applyStack` closes what it drops through each view's own hide path.

/** A settled promise for the arms that have no reducer promise to hand back. */
const DONE: Promise<void> = Promise.resolve();
/** The care in flight per monster (its token), set by the `care` arm of `dispatch`. */
const careInFlight = new Map<bigint, object>();

/** The kinds one feedback action's outcome takes: its own success kind, its own rejection, and the
 *  shared link-down kind when no call was made (uif-4b). */
interface ActionKinds {
  readonly ok: SinkKind;
  readonly rejected: SinkKind;
}

/** A feedback action's sink: the outcome goes to its kind's policy channel (the toast for every
 *  action here). No overlay owns a message line, so a late settle after its overlay closed paints
 *  nothing into it (UIF4B.3); the timed toast carries the outcome instead, as `reportError` does
 *  for a frame that was left. */
const actionFeedback =
  (kinds: ActionKinds) =>
  (message: string, outcome: CareOutcome): void => {
    route(outcome === 'disconnected' ? 'link-down-send' : kinds[outcome], message);
  };
const SHOP_BUY = actionFeedback({ ok: 'shop-buy-ok', rejected: 'shop-rejected' });
const SHOP_SELL = actionFeedback({ ok: 'shop-sell-ok', rejected: 'shop-rejected' });
const RENAME = actionFeedback({ ok: 'rename-saved', rejected: 'rename-rejected' });

/** Run one command. Not async: each arm hands back its own reducer promise (a view's lock holds
 *  until it settles), and a synchronous throw stays synchronous. No default arm, so a new
 *  `Command` fails client-typecheck here. `line` is the outcome line of the frame that sent it
 *  (qf-2: the Monsters sheet's care and train answer there); a view callback passes none. */
export function dispatch(command: Command, line?: OutcomeLine): Promise<void> {
  if (refusedInBattle(command)) return DONE;
  // An answer leaves the request out of the world's notices until the server row changes (ctl-13).
  // The add stays optimistic — on answer, not settle, so the banner never flashes while the answer
  // is in flight; the arm's reject path releases it again (`releaseAnswered`, C5).
  if (command.kind === 'cancelTradeSession') markAnswered(`session-${command.sessionId}`);
  if (command.kind === 'acceptChallenge' || command.kind === 'declineChallenge')
    markAnswered(`challenge-${command.challengeId}`);
  switch (command.kind) {
    case 'pop':
      applyStack(contextStack, popTop(contextStack));
      return DONE;
    case 'popToBase':
      if (signInGateView() === undefined) applyStack(contextStack, popToBase(contextStack));
      else holdSignInGate();
      return DONE;
    case 'openMenu': {
      // The screens the menu opens read store state keyed by identity, which is '' before join.
      // At the bare battle base Start opens it over the battle (CTL6C.1), whose overlay holds focus
      // and outranks every other open request.
      if (
        identity !== '' &&
        (isBareBattle(contextStack) || overlayVerdict('menuView').kind === 'allow')
      ) {
        openMenu();
      }
      return DONE;
    }
    case 'toggleHelp':
      if (helpView?.visible) {
        applyStack(contextStack, contextStep(contextStack, { kind: 'pop', id: 'helpView' }).stack);
      } else if (
        // At the bare battle base Select opens it over the battle, as Start opens the menu there.
        isBareBattle(contextStack) ||
        overlayVerdict('helpView').kind === 'allow'
      ) {
        openHelp();
      }
      return DONE;
    case 'reportProblem':
      // How to Play's Report a problem row (uif-14b): the same bundle F9 saves, through the same path.
      downloadBugBundle();
      return DONE;
    case 'care': {
      // The whole decision (frozen gate / await / exactly-one message) lives in the tested
      // performCare core. The answer goes to the line of the frame that sent it (the Monsters
      // sheet's, qf-2; a frame left since paints nothing), or with no such line to the toast (uif-4).
      // qf-9: one care in flight per monster: a second A before the answer would flash "Cared!"
      // then the cooldown.
      const { monsterId } = command;
      if (careInFlight.has(monsterId)) return DONE;
      const cared = i18nT('raising.feedback.cared');
      const token = {};
      careInFlight.set(monsterId, token);
      return performCare({
        call: () => liveReducers()?.care({ monsterId }),
        successMessage: cared,
        where: 'care',
        showFeedback: (message, outcome) => {
          if (line !== undefined) line(message, outcome === 'ok' ? 'ok' : 'error');
          else
            route(
              outcome === 'ok'
                ? 'care-success'
                : outcome === 'disconnected'
                  ? 'link-down-send'
                  : 'care-rejected',
              message,
            );
        },
      }).finally(() => {
        // Only this care's own token releases: a reconnect may have cleared it and a newer care
        // taken the slot.
        if (careInFlight.get(monsterId) === token) careInFlight.delete(monsterId);
      });
    }
    case 'train': {
      // Success is the sheet's own "Fed" line once the batch lands; a failure goes to `line`.
      const { monsterId, foodItemId } = command;
      return sendGuarded(
        'train',
        () => conn?.live()?.reducers.train({ monsterId, foodItemId }),
        undefined,
        line,
      );
    }
    case 'evolve': {
      // The CHOSEN species, from the panel's path picker: the client never resolves an ambiguous
      // evolution itself, and the server re-validates the same gates.
      const { monsterId, toSpecies } = command;
      return sendGuarded('evolve', () => conn?.live()?.reducers.evolve({ monsterId, toSpecies }));
    }
    case 'setNickname': {
      const { monsterId, nickname } = command;
      return sendGuarded('nickname', () =>
        conn?.live()?.reducers.setNickname({ monsterId, nickname }),
      );
    }
    case 'setPartySlot': {
      const { monsterId } = command;
      const move = resolvePartySlot(command.slot, store.ownMonsters(identity), PARTY_SIZE);
      if (move.kind === 'partyFull') {
        reportError('party-full', i18nT('chrome.status.partyFull'));
        return DONE;
      }
      const { slot } = move;
      return sendGuarded('party', () => conn?.live()?.reducers.setPartySlot({ monsterId, slot }));
    }
    case 'healParty': {
      // The location the bound heal frame names: healing happens only at a healer (B13). The
      // server still validates zone and cooldown.
      const { locationId } = command;
      return sendGuarded('heal', () => conn?.live()?.reducers.healParty({ locationId }));
    }
    case 'buy': {
      const { shopId, itemId, qty } = command;
      if (refusedShopQty('buy', qty)) return DONE;
      // The line is resolved now, from the rows as they are at the send.
      const moved = buyFeedback(shopId, itemId, qty, store.allShopItems(), store.itemDefs());
      return performCare({
        call: () => liveReducers()?.buy({ shopId, itemId, qty }),
        successMessage:
          moved.kind === 'item'
            ? tf('shop.feedback.buy.item', { qty, name: moved.name, gold: moved.gold })
            : tf('shop.feedback.buy.count', { qty }),
        where: 'buy',
        showFeedback: SHOP_BUY,
      });
    }
    case 'sell': {
      const { itemId, qty } = command;
      if (refusedShopQty('sell', qty)) return DONE;
      // Resolved now as well: a sell-all removes the inventory row before the line shows.
      const moved = sellFeedback(itemId, qty, store.itemDefs());
      return performCare({
        call: () => liveReducers()?.sell({ itemId, qty }),
        successMessage:
          moved.kind === 'item'
            ? tf('shop.feedback.sell.item', { qty, name: moved.name, gold: moved.gold })
            : tf('shop.feedback.sell.count', { qty }),
        where: 'sell',
        showFeedback: SHOP_SELL,
      });
    }
    // Trade sessions. No success line: the editor shows the outcome, and a confirm that resolves
    // has not necessarily confirmed (the server may have reset the marks instead). A rejection is
    // the server's own reason.
    case 'openTradeSession': {
      const partner = command.partnerIdentity;
      return sendGuarded(
        'trade-open',
        () => {
          const sent = conn?.live()?.reducers.openTradeSession({ partner: new Identity(partner) });
          // Only a call that was really made waits for a row.
          if (sent !== undefined) notePendingTradeOpen(partner);
          return sent;
        },
        () => {
          dropPendingTradeOpen(partner);
          // The two players pressed Trade at once and the other's session won: that is the trade
          // this player asked for, so its editor opens.
          const theirs = sessionWith(store.allTradeSessions(), identity, partner);
          if (theirs !== undefined && worldIsBare()) openTradeEditor(theirs.sessionId);
        },
      );
    }
    case 'openTradeEditor':
      openTradeEditor(command.sessionId);
      return DONE;
    case 'setTradeOffer': {
      const { sessionId, monsterIds, items, currency } = command;
      return sendGuarded('trade-offer', () =>
        conn?.live()?.reducers.setTradeOffer({
          sessionId,
          monsterIds: [...monsterIds],
          items: items.map((line) => ({ itemId: line.itemId, qty: line.qty })),
          currency,
        }),
      );
    }
    case 'confirmTradeSession': {
      const { sessionId, revision } = command;
      return sendGuarded('trade-confirm', () =>
        conn?.live()?.reducers.confirmTradeSession({ sessionId, revision }),
      );
    }
    case 'cancelTradeSession': {
      const { sessionId } = command;
      return sendGuarded(
        'trade-cancel',
        () => conn?.live()?.reducers.cancelTradeSession({ sessionId }),
        releaseAnswered(`session-${sessionId}`),
      );
    }
    case 'challenge': {
      // bt-15 (BT15.1): the committed list is the first `partySize` ELIGIBLE monsters (party-slotted,
      // conscious, untraded, slot order), read inside the closure AT SEND TIME; the server derives
      // `format` from its length. The sheet already re-validated the size at A (actionSheetModel.ts);
      // this re-check is belt and braces for the closure: fewer eligible than picked sends nothing —
      // never a shorter list than the pick the player confirmed.
      const { targetIdentity: target, partySize } = command;
      return sendGuarded('pvp-challenge', () => {
        const partyIds = eligibleChallengeIds().slice(0, partySize);
        if (partyIds.length < partySize) return undefined;
        return conn?.live()?.reducers.challengePvp({ target: new Identity(target), partyIds });
      });
    }
    case 'acceptChallenge': {
      const { challengeId } = command;
      return sendGuarded(
        'pvp-accept',
        () => conn?.live()?.reducers.acceptChallenge({ challengeId, partyIds: ownPartyIds() }),
        releaseAnswered(`challenge-${challengeId}`),
      );
    }
    case 'declineChallenge': {
      const { challengeId } = command;
      return sendGuarded(
        'pvp-decline',
        () => conn?.live()?.reducers.declineChallenge({ challengeId }),
        releaseAnswered(`challenge-${challengeId}`),
      );
    }
    case 'cancelChallenge': {
      const { challengeId } = command;
      return sendGuarded('pvp-cancel', () =>
        conn?.live()?.reducers.cancelChallenge({ challengeId }),
      );
    }
    case 'setProfileName': {
      // performCare (frozen gate first, reduceErrorMessage on reject — no InternalError leak),
      // not sendGuarded/reportError. The overlay stays open on success and on reject.
      const { name } = command;
      return performCare({
        call: () => liveReducers()?.setProfileName({ name }),
        successMessage: i18nT('chrome.rename.updated'),
        where: 'set-profile-name',
        showFeedback: RENAME,
      });
    }
    case 'submitQueue': {
      // bt-11: a unit's plan (a live commit or a pre-queue) to `submit_queue`; the server costs it
      // on its board and refuses with a typed reason, reported like every other rejection.
      const { battleId, unitId, entries } = command;
      return sendGuarded(
        'submit-queue',
        () => conn?.live()?.reducers.submitQueue({ battleId, unitId, entries: [...entries] }),
        // A refusal (a stale turn, a race) releases the unit's in-flight key so the next commit for
        // the same turn goes out (REV B2.3); a success keeps it until the READY row, the landed
        // budget or a new turn. The repaint runs inside a promise handler: a throw is reported, not
        // left as an unhandled rejection.
        () => {
          try {
            tacticsBattle?.release(unitId);
          } catch (err) {
            reportPaintError(err);
          }
        },
      );
    }
    case 'cancelQueue': {
      // The cancel race (design §2.3): a row consumed at TurnStart answers `AlreadyActing`, which
      // is a notice ("Too late — already acting"), not an error; every other refusal is reported.
      const { battleId, unitId } = command;
      return sendGuarded('cancel-queue', () =>
        conn
          ?.live()
          ?.reducers.cancelQueue({ battleId, unitId })
          ?.catch((err: unknown) => {
            if (!isAlreadyActing(err)) throw err;
            route('queue-too-late', queueTooLate());
          }),
      );
    }
    case 'forfeit': {
      // bt-15 (BT15.3): the shell's confirmed Forfeit row. Active + PvP ruleset only on the server
      // (a Deploying battle is "not active"; a second press on a finished battle is refused) —
      // every refusal is reported like any other rejection.
      const { battleId } = command;
      return sendGuarded('forfeit', () => conn?.live()?.reducers.forfeit({ battleId }));
    }
    case 'deployUnits': {
      // bt-12 (BT12.2): the confirmed deploy of a Deploying wild battle. The server validates every
      // pick (owned, in the party, conscious, distinct, slot in range) and refuses with a reason,
      // reported like every other rejection; empty picks are never sent.
      const { battleId, picks } = command;
      if (picks.length === 0) return Promise.resolve();
      return sendGuarded('deploy-units', () =>
        conn?.live()?.reducers.deployUnits({ battleId, picks: [...picks] }),
      );
    }
    case 'advanceDialogue': {
      const { choiceIdx } = command;
      // qf-6: the server refuses a reply chosen too far from the NPC, in another zone, or with the
      // NPC gone — and writes nothing (an Err aborts the transaction). The client ends such a
      // conversation itself: catalogued copy on the toast (QF6.2; uif-4), then the ONE dismiss path,
      // whose server-side delete closes the overlay (never hidden locally; QF6.1). Only for the
      // conversation the reply was sent for (a later talk or another tab is left alone); a dismiss
      // already in flight closes it and keeps a picked shop. Every other rejection keeps
      // sendGuarded's report, so a battle-suspended or deletion-gated dialogue is never ended.
      const sent = store.ownConversation(identity);
      return sendGuarded('advance', () =>
        conn
          ?.live()
          ?.reducers.advanceDialogue({ choiceIdx })
          ?.catch((err: unknown) => {
            const reason = conversationEndReason(err);
            if (reason === undefined) throw err;
            const cur = store.ownConversation(identity);
            if (
              sent === undefined ||
              cur === undefined ||
              cur.npcEntityId !== sent.npcEntityId ||
              cur.currentNodeId !== sent.currentNodeId
            ) {
              return;
            }
            route('dialogue-ended', endedLine(reason));
            if (!shopOpen.dismissPending) void dispatch({ kind: 'dismissDialogue' });
          }),
      );
    }
    case 'dismissDialogue':
      // Ends the conversation and cancels a pending shop open (last intent wins). The client
      // never hides the dialogue itself: the server's row deletion does.
      stepShopOpen({ kind: 'dismissRequested' });
      return DONE;
    case 'pickShop':
      // The greet-then-shop choice (last pick wins): it ends the conversation, and the shop opens
      // on the first batch with no conversation.
      stepShopOpen({ kind: 'shopPicked', shopId: command.shopId });
      return DONE;
    case 'claimSignIn':
      // The command checks the offer itself: hiding Sign In does not disable it.
      if (SIGN_IN_OFFER.kind === 'provider') conn?.startSignIn();
      return DONE;
    case 'claimJoin':
      applyClaim({
        kind: 'join-requested',
        hasLiveConnection: conn !== undefined && !conn.linkFrozen(),
      });
      return DONE;
    case 'claimDecline':
      applyClaim({
        kind: 'decline-confirmed',
        hasLiveConnection: conn !== undefined && !conn.linkFrozen(),
      });
      return DONE;
    case 'deleteAccount':
      applyPrivacy({ kind: 'delete-confirmed', hasLiveConnection: privacyLinkLive() });
      return DONE;
    case 'cancelAccountDeletion':
      applyPrivacy({ kind: 'cancel-deletion-requested', hasLiveConnection: privacyLinkLive() });
      return DONE;
    case 'requestDataExport':
      applyPrivacy({ kind: 'export-requested', hasLiveConnection: privacyLinkLive() });
      return DONE;
    case 'unbindWorldAccount':
      applyPrivacy({ kind: 'unbind-confirmed', hasLiveConnection: privacyLinkLive() });
      return DONE;
    default:
      return command satisfies never;
  }
}

/** Refuse a buy or sell whose quantity the reducer's u32 cannot carry: nothing is sent and no
 *  shop line is shown. Reject, never clamp. It is an adapter bug, not player input, so it is
 *  logged and the player is told nothing. `qty` is its own argument: it may not be printable. */
function refusedShopQty(kind: 'buy' | 'sell', qty: number): boolean {
  if (validShopQty(qty)) return false;
  console.error(`[dispatch] ${kind}: qty is not a quantity the reducer can carry`, qty);
  return true;
}

/** A command the battle refuses (CTL6C.3): the stack holds a battle base and the command is not
 *  battle-safe. Its reason is a timed toast (uif-4: no longer held until the battle is over), spoken
 *  through the live region; a refusal is not an error, so nothing reaches the error ring. No sync here: every
 *  batch re-derives the base (`reconcileStack`) before any listener that dispatches. A link drop
 *  can leave it a frame stale, where a refusal on the frozen link changes nothing. */
function refusedInBattle(command: Command): boolean {
  if (!battleRefused(contextStack, command)) return false;
  // A toast kind, painted on the toast; spoken at once, not through the notice pump, so the reason
  // is said in the refusal's own coalescing window (CTL6C-3-ANNOUNCE-REFUSAL).
  const reason = i18nT('menu.disabled.inBattle');
  paintToast(reason);
  announceNow(reason);
  return true;
}

/** Apply a stack move: close every frame `next` drops, top first (the order the retired Escape
 *  ladder closed them in, so privacy's dismiss flush still finds the claim shown), each through
 *  its own path; then sync, so the stack again lists exactly what is shown. */
export function applyStack(prev: Stack, next: Stack): void {
  for (const frame of stackDiff(prev, next).closed) closeFrame(frame);
  syncStack();
}

function closeFrame(frame: UpperFrame): void {
  // A text-entry frame is typing over its owner: stopping it closes nothing.
  if (frame.kind === 'textEntry') return;
  switch (frame.id) {
    case 'dialogueView':
      // A server conversation is ended, never hidden: its frame stays until the row goes.
      void dispatch({ kind: 'dismissDialogue' });
      break;
    case 'battleView':
      // The terminal outcome continues: latch it so the next batch never re-pops it.
      continueOutcome();
      break;
    default:
      hideFrame(frame.id);
  }
}

/** The catalogued line for a conversation the server ended on a refused advance (QF6.2): it says
 *  the conversation ended and why. A literal switch — catalog keys are never built dynamically. */
function endedLine(reason: ConversationEndReason): string {
  switch (reason) {
    case 'walkedAway':
      return i18nT('dialogue.ended.walkedAway');
    case 'leftZone':
      return i18nT('dialogue.ended.leftZone');
    case 'npcGone':
      return i18nT('dialogue.ended.npcGone');
    default:
      return reason satisfies never;
  }
}

// --- the owner function main.ts calls ---------------------------------------------------------

/** Release every monster's care slot: the SDK never settles a reducer promise after a drop, so a
 *  care sent before it would hold its monster's slot for the life of the page. `main()`'s
 *  reconnect path calls this. */
export function clearCareInFlight(): void {
  careInFlight.clear();
}
