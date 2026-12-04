// shell/interact — what A does at the world base: the candidates the character faces, the run of
// what A or a sheet row chose, the world port the screen host reads, the hint bar's chips, the
// chip's and the sheets' words, and the party ids a challenge commits. Only this module assigns the
// bindings it declares: `main.ts` calls the chip and word functions it exports and registers the
// batch listener that counts the batch for the candidate memo (`countInteractBatch`) as its first;
// `shell/input.ts` hands `worldPort` to the screen host; `shell/commands.ts` reads the party ids.
// Module scope declares the memo, the batch count, the last reported failure, the port and the two
// party-id reads: it registers no listener, writes nothing to the document and resolves no catalog
// string.

import { interact_candidates_coded } from '../../../client-wasm/pkg/client_wasm.js';
import { CLOSE_KEY, sizeOfRow } from '../ui/actionSheetModel';
import type { Stack } from '../ui/contextStack';
import { normalizeError } from '../ui/errorRing';
import { buildHealViewModelForLocation } from '../ui/healModel';
import { type HintChip, hintBar } from '../ui/hintBarModel';
import { t as i18nT, tf } from '../ui/i18n/resolver';
import {
  type CandidatesFn,
  type InteractAction,
  type InteractCandidate,
  type InteractChip,
  interactChip,
  marshalInteract,
  pendingChallengeIdentities,
  resolveCandidates,
} from '../ui/interactModel';
import { buildNotices, dismissKeys, type Notice, type RequestNotice } from '../ui/noticeModel';
import { challengeSizes, consciousPartyIds } from '../ui/pvpModel';
import type { WorldPort } from '../ui/screens/index';
import { sessionWith } from '../ui/tradeSessionModel';
import { battleHint, tradedIds } from './battleFrame';
import { commandPort } from './commandPort';
import { PARTY_SLOT_NONE } from './config';
import { dismissErrorToast, pushError } from './feedback';
import { frameOpenOf, openFrame, overlayVerdict, screenHost } from './frames';
import { held, keycap } from './inputState';
import { predictor } from './movement';
import { dismissRequest, livePending, noticeInput } from './notices';
import { bindHealLocation } from './screenContext';
import { openSocial, openTradeEditor, pendingTradeOpen, tradeOpenExpired } from './screens';
import { conn, identity, sendGuarded, store } from './session';
import { evolutionNoticeOk, healView } from './views';

/** The export, read lazily: a test's wasm mock that lacks it gives no candidates, not a throw. */
function interactCandidatesFn(): CandidatesFn | undefined {
  try {
    return interact_candidates_coded;
  } catch {
    return undefined;
  }
}

// A real Err from the export (a malformed entity) is logged and surfaced once per message, never
// silent; the world then offers nothing.
let lastInteractErrorMessage: string | null = null;
function reportInteractError(err: unknown): void {
  let message: string;
  try {
    message = `interact: ${normalizeError('uncaught', err).message}`;
  } catch {
    message = 'interact: [unstringifiable error]';
  }
  if (message === lastInteractErrorMessage) return;
  lastInteractErrorMessage = message;
  console.error('[interact] candidates error', err);
  pushError('uncaught', message);
}

// What the character faces (ctl-10a): the wasm rule's candidates from the PREDICTED tile and
// facing (what is drawn; the authoritative row until there is one), in the authoritative zone.
// Memoised on (batch, identity, zone, tile, facing), so the chip asks once per change, never per
// frame, and A and Y reuse the chip's answer.
let interactBatch = 0;
/** The body of the batch listener that counts the batch for the candidate memo, which `main.ts`
 *  registers as its first batch listener. */
export function countInteractBatch(): void {
  interactBatch++;
}
let interactMemo: { readonly key: string; readonly cands: readonly InteractCandidate[] } | null =
  null;
function worldCandidates(): readonly InteractCandidate[] {
  const own = store.ownCharacter(identity);
  if (own === undefined) return [];
  const pred = predictor.predicted;
  const origin = {
    x: pred?.pos.x ?? own.row.tileX,
    y: pred?.pos.y ?? own.row.tileY,
    facing: pred?.facing ?? own.row.facing,
    zone: own.row.zoneId,
  };
  const key = `${interactBatch}|${identity}|${origin.zone}|${origin.x}|${origin.y}|${origin.facing}`;
  if (interactMemo?.key !== key) {
    const input = marshalInteract(
      store.allNpcs(),
      Array.from(store.characters(), (c) => c.row),
      store.allPlayers(),
      store.healLocations(),
      store.ownEntityId(identity),
      pendingChallengeIdentities(store.allChallenges()),
    );
    interactMemo = {
      key,
      cands: resolveCandidates(interactCandidatesFn(), origin, input, reportInteractError),
    };
  }
  return interactMemo.cands;
}

/** What the character faces at the live world base with no world sheet open, else null. */
export function facedChip(live: boolean): InteractChip | null {
  return live && !screenHost.sheetOpen ? interactChip(worldCandidates()) : null;
}

/** The hint bar's chips for `stack` with the world's live state, which the frame loop paints
 *  (ctl-13). `chip` is what the character faces, else null. */
export function hintChips(
  stack: Stack,
  chip: InteractChip | null,
  notices: readonly Notice[],
  pending: readonly RequestNotice[],
): readonly HintChip[] {
  return hintBar(
    stack,
    keycap,
    notices,
    {
      target:
        chip === null
          ? null
          : chip.kind === 'single'
            ? interactVerb(chip.action)
            : i18nT('chrome.chip.ok'),
      sheetOpen: screenHost.sheetOpen,
      // uif-12 (UIF12.3): A chooses a row of a multi-row picker (not its Challenge confirm).
      picker:
        screenHost.sheet !== null &&
        screenHost.sheet.confirm === null &&
        screenHost.sheet.entries.length > 1,
      requestWaiting: pending.length > 0,
    },
    // bt-12: the shown tactical view's verbs — the shell's, else the deploy panel's (both screens).
    battleHint(),
    { quickMove: screenHost.monstersQuickMove },
  );
}

/** Run what A or a sheet row chose at the world (ctl-10a). Exhaustive, no default arm. Only the
 *  world base asks (`ScreenHost.button`), which keeps it out of a battle and from under a frame
 *  (CTL6C.3). Talk and shop share the talk reducer (greet-then-shop); heal binds the heal frame to
 *  that location and transacts nothing. Trade opens the editor on the session the two players
 *  already share, else asks the server for one (the editor opens when its row arrives); a challenge
 *  arrives here only after its Yes-default confirm (ctl-10b). The server re-validates on every send. */
function runInteract(action: InteractAction): void {
  switch (action.kind) {
    case 'talk':
    case 'shop':
      sendGuarded('talk', () => conn?.live()?.reducers.talk({ npcEntityId: action.npcEntityId }));
      break;
    case 'heal':
      bindHealLocation(action.locationId);
      openFrame(
        'healView',
        frameOpenOf(() => healView),
        () =>
          healView?.render(
            buildHealViewModelForLocation(
              action.locationId,
              store.healLocations(),
              store.itemDefs(),
            ),
          ),
      );
      break;
    case 'trade': {
      const partner = action.playerIdentity;
      const existing = sessionWith(store.allTradeSessions(), identity, partner);
      if (existing !== undefined) {
        openTradeEditor(existing.sessionId);
        break;
      }
      // One open per partner at a time: a second press while the first is in flight sends nothing.
      if (pendingTradeOpen?.partner === partner && !tradeOpenExpired(pendingTradeOpen)) break;
      held.clear();
      void commandPort.dispatch({ kind: 'openTradeSession', partnerIdentity: partner });
      break;
    }
    case 'challenge':
      // bt-15 (BT15.1): a challenge reaches `dispatch` only as a SIZED Command from the confirm's
      // size row (worldScreen.ts); the bare action runs nothing, so no path sends an unsized one.
      break;
  }
}

export const worldPort: WorldPort = {
  candidates: worldCandidates,
  run: runInteract,
  // bt-15 (BT15.1): the party sizes a Challenge confirm offers, largest first — over the eligible
  // party (conscious, untraded, slot order), read live at every press.
  challengeSizes: () => challengeSizes(eligibleChallengeIds().length),
  notices: {
    notices: () => buildNotices(noticeInput()),
    pending: livePending,
    dismiss: (key) => {
      if (key === 'error') {
        dismissErrorToast();
        return;
      }
      // The banner's own OK: its in-flight lock sends one ack until that ack settles.
      if (key === 'evolution') {
        evolutionNoticeOk?.click();
        return;
      }
      // B on a line standing for several trade requests dismisses all of them.
      const notice = buildNotices(noticeInput()).find((n) => n.key === key);
      for (const k of notice === undefined ? [key] : dismissKeys(notice)) dismissRequest(k);
    },
    // View opens Social on the request's tab, through the same verdict as its own hotkey.
    view: (n) => {
      if (overlayVerdict(n.request === 'trade' ? 'tradeView' : 'pvpView').kind !== 'allow') return;
      held.clear();
      openSocial(n.request === 'trade' ? 'trades' : 'challenges');
    },
  },
};

/** The chip's and the sheet's words, each a literal catalog key (the catalog parity scan). */
export function interactVerb(action: InteractAction): string {
  switch (action.kind) {
    case 'talk':
      return i18nT('interact.verb.talk');
    case 'shop':
      return i18nT('interact.verb.shop');
    case 'heal':
      return i18nT('interact.verb.heal');
    case 'trade':
      return i18nT('interact.verb.trade');
    case 'challenge':
      return i18nT('interact.verb.challenge');
  }
}

/** A Challenge confirm row's word (bt-15, BT15.1): a size row is `N vs N`, the last row is No —
 *  each a literal catalog key (the catalog parity scan). */
export function sizeRowLabel(key: string): string {
  const n = sizeOfRow(key);
  return n === null ? i18nT('prompt.no') : tf('interact.challenge.size', { n });
}

/** The Close row's word (uif-12, UIF12.2): the kit's, for the layout key that names no entry. */
export function closeRowLabel(): string {
  return i18nT('kit.sheet.close');
}

/** A request sheet row's word (ctl-13), each a literal catalog key (the catalog parity scan). */
export function requestRowLabel(key: string): string {
  if (key === CLOSE_KEY) return closeRowLabel();
  if (key === 'accept') return i18nT('notice.sheet.accept');
  return key === 'decline' ? i18nT('notice.sheet.decline') : i18nT('notice.sheet.view');
}

export function interactName(c: InteractCandidate): string {
  return c.kind === 'heal' ? i18nT('interact.healer') : c.name;
}

/** The A button's live keycap, from the last-used device's table. */
export function interactKeycap(): string {
  return keycap('A');
}

export function interactChipText(chip: InteractChip): string {
  const key = interactKeycap();
  return chip.kind === 'single'
    ? tf('interact.chip', {
        key,
        verb: interactVerb(chip.action),
        name: interactName(chip.candidate),
      })
    : tf('interact.choose', { key });
}

export const ownPartyIds = (): bigint[] =>
  store
    .ownMonsters(identity)
    .filter((m) => m.partySlot !== PARTY_SLOT_NONE)
    .map((m) => m.monsterId);

/** bt-15 (BT15.1): the monsters a challenge may commit — party-slotted, conscious and untraded, in
 *  slot order (`consciousPartyIds`); the pick sends the first N of them. */
export const eligibleChallengeIds = (): bigint[] =>
  consciousPartyIds(store.ownMonsters(identity), tradedIds(), PARTY_SLOT_NONE);
