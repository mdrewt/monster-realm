// shell/menu — the main menu and the sign-in gate: the menu's state, its paint, the frame each
// entry opens, and the two gates that hold the menu frame while the server has not admitted the
// player (the sign-in gate and a world's own gate). Only this module assigns the bindings it
// declares: `main.ts` calls its paint, its pointer pick, the gates' functions, `standHostNotice`
// and `installMenuHost`, and registers two batch listeners that call into it (`lowerGateOnJoin`, and
// the notices listener's `followRequestBadge`); `shell/input.ts` reads `menuState` and calls
// `openMenu`, `applyMenuStep`, `profileSectionOf` and `signInGateView` from the router and the
// accelerators; `shell/commands.ts` calls `openMenu`, `signInGateView` and `holdSignInGate` from
// the dispatcher; `shell/devHooks.ts` reads `menuState`.
// What it needs from the boot, `main.ts` installs once (`installMenuHost`). Module scope builds the
// menu's and the gates' initial states: it registers no listener, writes nothing to the document
// and resolves no catalog string.

import type { AccelPath } from '../input/router';
import {
  doorAsksPassword,
  WORLD_GATE_INITIAL,
  type WorldGateEvent,
  type WorldGateState,
  worldGateStep,
} from '../net/worldTicket';
import { openExternal } from '../platform/handoff';
import {
  buildSignInGateView,
  notOwnedLine,
  OWNERSHIP_STORE_URL,
  SIGN_IN_GATE_INITIAL,
  type SignInGateEvent,
  type SignInGateState,
  signInGateStep,
} from '../ui/claimModel';
import { popPlayerFrames } from '../ui/contextStack';
import { feedbackAnnouncement } from '../ui/frame';
import { type MenuTarget, withRequestBadge } from '../ui/menuModel';
import type { MenuPointerInput } from '../ui/menuView';
import { EMPTY_NAV_MEMORY } from '../ui/nav';
import {
  type MainMenuStep,
  mainMenuPick,
  mainMenuStep,
  menuViewModel,
  openMainMenu,
  openSignInGate,
} from '../ui/screens/mainMenuScreen';
import type { ProfileSection } from '../ui/screens/profileScreen';
import type { SocialTab } from '../ui/screens/types';
import { openProfile, SIGN_IN_OFFER } from './account';
import { commandPort } from './commandPort';
import {
  announceNow,
  droppedNotice,
  hintOnMenu,
  queueNotice,
  reportError,
  resetStatusNotice,
  statusNotice,
} from './feedback';
import {
  contextStack,
  type FrameOpen,
  frameOpenOf,
  menuPlace,
  openFrame,
  openSeated,
  syncStack,
} from './frames';
import { livePending } from './notices';
import { bindMonstersTab } from './screenContext';
import {
  openControls,
  openHelp,
  openQuestLog,
  openSocial,
  refreshBox,
  refreshRaising,
} from './screens';
import { buildWorldGateView, conn, identity, store, worldStatusLine } from './session';
import { boxView, menuView, raisingView } from './views';

/** What the menu reaches up to the boot for: `main.ts` hands both in. */
export interface MenuHost {
  /** The locale the boot negotiated: a gate's times are written in it. */
  readonly locale: string;
  /** Whether this client can ask a world for its account check (the boot built a world access). */
  readonly worldAccess: boolean;
}

// The installed menu host. Until `installMenuHost` runs, a read of it throws.
let menuHost: MenuHost | undefined;

/** Install the menu host. `main.ts` calls this once, at its own module scope, before it registers
 *  its first listener. */
export function installMenuHost(host: MenuHost): void {
  menuHost = host;
}

function host(): MenuHost {
  if (menuHost === undefined) throw new Error('shell/menu: the menu host is not installed');
  return menuHost;
}

/** The main menu's screen state. Its nav memory outlives every close, so a reopened menu lands
 *  on the last entry used this session (CTL5.3). */
export let menuState = openMainMenu(EMPTY_NAV_MEMORY);

// The host notice of this visit (`standHostNotice`), kept for the life of the page.
let hostNotice: string | undefined;
// Whether the notice has been queued for the live region with a gate line: the first gate line the
// page says carries it, in the same message, because the queue holds one.
let hostNoticeQueued = false;

/** The notice that this server is run by its host, on a visit that is due one. A gate shows it in
 *  a line of its own, beside the gate's own sentence; an open menu is repainted. It announces
 *  nothing: the next gate line that is said carries it (`sayGateLine`). */
export function standHostNotice(text: string): void {
  hostNotice = text;
  if (menuView?.visible) renderMenu();
}

export function renderMenu(): void {
  const vm = menuViewModel(menuState);
  // A standing world hint outranks the menu's own line (a persistent state over a disabled reason
  // or a Y-description, WF1-A9). Painted here only, never into `menuState`, so applyMenuStep's
  // once-per-change announcement never says it again (setWorldHint already did). A gate paints the
  // host notice in its notice line, so that hint does not take the gate's sentence.
  const hint = hintOnMenu();
  const notice = menuState.gate === undefined ? undefined : hostNotice;
  menuView?.render({
    ...vm,
    feedback: hint === null || hint === notice ? vm.feedback : { kind: 'error', text: hint },
    labels: withRequestBadge(vm.labels, livePending().length > 0),
    ...(notice === undefined ? {} : { notice }),
  });
}

/** Whether a request waited at the last batch: a batch that flips it repaints an open menu. */
let menuBadged = false;

/** What keeps the menu frame on top while it is a gate (`FrameOpen.gate`). */
const GATE_HOLD: FrameOpen['gate'] = {
  up: () => menuState.gate !== undefined,
  suspended: () => document.getElementById('menu-overlay')?.hasAttribute('inert') === true,
  raise: () => {
    menuView?.hide();
    menuView?.show();
  },
};

/** The SINGLE entry point: the root list, on the last entry used; while the sign-in gate is up,
 *  the gate instead. */
export function openMenu(): void {
  const gate = signInGateView();
  // Over a battle the menu is read-only: what is not battle-safe is disabled (CTL6C.3).
  menuState =
    gate === undefined
      ? openMainMenu(menuState.memory, contextStack[0].kind === 'battle')
      : openSignInGate(menuState.memory, gate);
  openFrame('menuView', { ...frameOpenOf(() => menuView), gate: GATE_HOLD }, () => {
    renderMenu();
    menuView?.show();
  });
}

/** The Profile section a path's tab names, if it names one. */
export function profileSectionOf(tab: AccelPath['tab']): ProfileSection | undefined {
  return tab === 'name' || tab === 'account' || tab === 'privacy' ? tab : undefined;
}

/** The Social tab a path's tab names, else null (a plain open: the screen picks). */
function socialTabOf(tab: AccelPath['tab']): SocialTab | null {
  switch (tab) {
    case 'trades':
    case 'challenges':
    case 'rankings':
    case 'players':
      return tab;
    default:
      return null;
  }
}

/** Open a menu entry's frame ABOVE the menu, through that frame's single open path. The menu
 *  stays open beneath it, so whichever way the child closes, the menu is back with its cursor on
 *  the entry. `tab` is the tab an accelerator's path names, read by the frame it belongs to:
 *  Monsters opens on Party without one, Social on the tab its screen picks (uif-15b), Profile on
 *  Name (uif-16b). */
function openMenuTarget(target: MenuTarget, tab?: AccelPath['tab']): void {
  // A second route to store reads keyed by identity, which is '' until the first onReady.
  if (identity === '') return;
  // Exhaustive switch, no default arm: a new target compiler-flags this site.
  switch (target) {
    case 'boxView':
      // uif-6 (UIF6.2): the tab is bound before the open and the open is seated, so the screen's
      // `init` opens on it and paints it at once: no synthesized button.
      bindMonstersTab(tab === 'storage' ? 'storage' : 'party');
      openSeated(
        'boxView',
        frameOpenOf(() => boxView),
        () => {
          boxView?.show();
          refreshBox();
        },
      );
      break;
    case 'raisingView':
      // Seated at the open, so the Bag paints then and not at the next batch or button.
      openSeated(
        'raisingView',
        frameOpenOf(() => raisingView),
        () => {
          raisingView?.show();
          refreshRaising();
        },
      );
      break;
    case 'questLogView':
      openQuestLog();
      break;
    case 'social':
      openSocial(socialTabOf(tab));
      break;
    case 'profileView':
      openProfile(profileSectionOf(tab) ?? 'name');
      break;
    case 'helpView':
      openHelp();
      break;
    case 'controlsView':
      openControls();
      break;
  }
}

/** Apply one menu step: the effect, then a repaint.
 *  `tab` is the tab an accelerator's path names (none from the menu: Monsters opens on Party,
 *  design §5, and Social on the tab its screen picks). */
export function applyMenuStep(step: MainMenuStep, tab?: AccelPath['tab']): void {
  // The feedback line is not a live region: a Y description or a disabled entry's reason is said
  // here, once per change of the line.
  const said = feedbackAnnouncement(menuState.feedback, step.state.feedback);
  if (said !== null) announceNow(said);
  menuState = step.state;
  switch (step.effect.kind) {
    case 'none':
      break;
    case 'open':
      openMenuTarget(step.effect.target, tab);
      break;
    case 'close':
      menuView?.hide();
      break;
    case 'signIn':
      // A world's gate has one action whatever its row says: the connection's account check.
      if (worldGate.phase !== 'hidden' && host().worldAccess) conn?.checkIn();
      else void commandPort.dispatch({ kind: 'claimSignIn' });
      break;
    case 'store':
      openExternal(OWNERSHIP_STORE_URL);
      break;
    case 'door':
      knockAtDoor();
      break;
  }
  renderMenu();
}

/** The press on the door's row. While a knock is in flight it changes nothing and the field keeps
 *  its text. A door that waits for a password gets what the field holds, taken out of the field
 *  into this one local; an empty field sends nothing and takes focus. Any other door is asked
 *  again with no password. */
function knockAtDoor(): void {
  if (worldGate.phase !== 'door' || worldGate.knocking) return;
  if (!doorAsksPassword(worldGate.why)) {
    conn?.knock();
    return;
  }
  const typed = menuView?.takeEntry() ?? '';
  if (typed === '') menuView?.focusEntry();
  else conn?.knock(typed);
}

// --- the sign-in gate ---------------------------------------------
// On a server that admits only players who own the game, the menu frame is the sign-in screen:
// the rules are ui/claimModel.ts's (`signInGateStep`, `buildSignInGateView`) and the frame's gate
// mode is ui/screens/mainMenuScreen.ts's. This block feeds the connection's two reports to the
// model and holds the frame open while the gate has a view. A target with no sign-in to offer (a
// single-player world, a friends server, a build with no issuer) has no view: there the gate is
// one status line saying why the player is not in the world.
let signInGate: SignInGateState = SIGN_IN_GATE_INITIAL;
// A single-player world's or a friends server's own gate (net/worldTicket.ts `worldGateStep`,
// shell/session.ts `buildWorldGateView`): up until that world has accepted the player's account.
// It shows in the same frame, and its one action is the connection's account check. A friends
// server's door raises it too, ahead of any connection (phase `door`): that gate needs no ticket
// source and no identity, and its one action is the connection's knock.
let worldGate: WorldGateState = WORLD_GATE_INITIAL;
// Whether the world last said that the player's account does not own the game. The gate then outlasts
// the own player row, in every phase: the player's own re-check can fail and change the phase while
// the world still refuses them.
let worldNotOwned = false;
/** The gate's line last queued for the live region and the message that carried it, so a repaint that
 *  changes nothing says nothing; null while the gate is down. */
let gateLine: { readonly line: string; readonly message: string } | null = null;

/** When a character moved to another client, written for the page's locale. */
const formatGateTime = (ms: number): string =>
  new Intl.DateTimeFormat(host().locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(ms),
  );

/** Whether neither gate is up. */
const gatesDown = (): boolean => signInGate.phase === 'hidden' && worldGate.phase === 'hidden';

/** The gate's view: a world's gate when this client can ask for its account check or the world's
 *  door keeps the page out, else the sign-in gate's. Undefined while both are down, and for a
 *  build that has nothing to offer. */
export const signInGateView = () =>
  (host().worldAccess || worldGate.phase === 'door'
    ? buildWorldGateView(worldGate, formatGateTime)
    : undefined) ?? buildSignInGateView(signInGate, SIGN_IN_OFFER);

/** What another announcement joined onto the gate's message in `text` (shell/battleFrame.ts
 *  `announce`), '' for none; undefined when `text` does not carry that message. */
function behindGateLine(text: string | null | undefined): string | undefined {
  if (gateLine === null || text == null) return undefined;
  if (text === gateLine.message) return '';
  return text.startsWith(`${gateLine.message} `)
    ? text.slice(gateLine.message.length + 1)
    : undefined;
}

/** Queue the gate's line for the live region, once, and again when a reconnect emptied the queue
 *  before the line was spoken. A gate that opens is followed by its frame's own label, and the live
 *  region says only the last message of a short window (ui/liveRegion.ts), so a line said at once
 *  would be lost: the frame pump speaks a queued one clear of the label. The queue holds one text, so
 *  another that waits there is joined behind the line. */
function sayGateLine(line: string): void {
  const dropped = behindGateLine(droppedNotice);
  if (gateLine?.line === line && dropped === undefined) return;
  const queued = statusNotice.queued?.text;
  const waiting = behindGateLine(queued);
  // The host notice goes with the first line that is spoken, not with one this line replaces.
  if ((waiting ?? dropped) !== undefined && gateLine?.message !== gateLine?.line) {
    hostNoticeQueued = false;
  }
  const withNotice = hostNotice !== undefined && !hostNoticeQueued;
  if (withNotice) hostNoticeQueued = true;
  const message = withNotice ? `${line} ${hostNotice}` : line;
  gateLine = { line, message };
  const more = waiting ?? queued;
  queueNotice(more ? `${message} ${more}` : message, performance.now());
}

/** The gate is down: its line is not said any more, and what was joined onto it still is, if the
 *  line had not been spoken. The queue speaks a message a second time when an announcement follows
 *  it closely, so one just spoken goes too. */
function dropGateLine(): void {
  if (gateLine === null) return;
  const { queued, spoken } = statusNotice;
  const waiting = behindGateLine(queued?.text);
  const unsaid = waiting ?? behindGateLine(droppedNotice);
  if (unsaid !== undefined && gateLine.message !== gateLine.line) hostNoticeQueued = false;
  if (waiting !== undefined || (queued === null && behindGateLine(spoken?.text) !== undefined)) {
    resetStatusNotice();
  }
  if (waiting) queueNotice(waiting, performance.now());
  gateLine = null;
}

/** Show the gate, or repaint it with its current view. It is the only screen a player the server
 *  has not admitted has, so every other player frame closes first; a conversation or a battle's
 *  outcome is the server's and stays beneath it. Nothing shows before the first
 *  applied snapshot: `onReady` shows a gate raised ahead of it. A door's gate is the exception: it
 *  is up before there is a connection to take a snapshot from. `onReconnect` shows the gate again
 *  at its tail, after the sweep closed the frame and the feedback reset cleared the status line.
 *  A gate with no view is one status line; a world's own line there is followed by a standing
 *  host notice, so a first visit reads both. */
export function showSignInGate(): void {
  if (gatesDown() || (identity === '' && worldGate.phase !== 'door')) return;
  const view = signInGateView();
  if (view === undefined) {
    const worldLine = worldStatusLine(worldGate, formatGateTime);
    let line: string | undefined;
    if (worldLine !== undefined) {
      line = hostNotice === undefined ? worldLine : `${worldLine} ${hostNotice}`;
    } else if (signInGate.phase !== 'hidden') {
      line = notOwnedLine();
    }
    if (line !== undefined) reportError('connect-failure', line);
    return;
  }
  if (menuPlace() !== 'top') commandPort.applyStack(contextStack, popPlayerFrames(contextStack));
  openMenu();
  sayGateLine(view.line.text);
}

/** Take the gate down: a menu frame open as the gate closes, and the menu is the ordinary one. */
function lowerSignInGate(): void {
  if (menuState.gate === undefined) return;
  menuView?.hide();
  menuState = openMainMenu(menuState.memory);
  dropGateLine();
  syncStack();
}

/** Show what the two gates say after a step: the frame comes down once neither is up. */
function syncGateFrame(): void {
  if (gatesDown()) lowerSignInGate();
  else showSignInGate();
}

/** One gate event: step the model, then show what it says. */
export function applySignInGate(event: SignInGateEvent): void {
  signInGate = signInGateStep(signInGate, event);
  syncGateFrame();
}

/** One event of a world's gate. A step that changes nothing (the own player row while the
 *  character plays elsewhere or is erased) repaints nothing. A removal closes the player's frames as it is first
 *  reported, also on a client whose gate is one status line. */
export function applyWorldGate(event: WorldGateEvent): void {
  if (event.kind === 'not-entitled') worldNotOwned = true;
  else if (event.kind === 'entitled' || event.kind === 'moved' || event.kind === 'removed') {
    worldNotOwned = false;
  }
  const next = worldGateStep(worldGate, event);
  if (next === worldGate) return;
  const justRemoved = next.phase === 'removed' && worldGate.phase !== 'removed';
  worldGate = next;
  if (justRemoved) commandPort.applyStack(contextStack, popPlayerFrames(contextStack));
  syncGateFrame();
}

/** Start's "close every frame" while the gate is up. On the gate it is B: the gate's stays line,
 *  and nothing closes. Under another frame (Help) everything closes back to the gate. */
export function holdSignInGate(): void {
  if (menuPlace() === 'top') applyMenuStep(mainMenuStep(menuState, { button: 'B', repeat: false }));
  else showSignInGate();
}

/** Both gates go down once the player has joined: the own player row is in the store. A world that
 *  says the account does not own the game refuses a player who is in it, so its gate stays. `main.ts`
 *  registers this as a batch listener. */
export function lowerGateOnJoin(): void {
  if (identity === '' || store.player(identity) === undefined) return;
  if (signInGate.phase !== 'hidden') applySignInGate({ kind: 'joined' });
  if (worldGate.phase !== 'hidden' && !worldNotOwned) applyWorldGate({ kind: 'joined' });
}

/** A click on an entry; ignored while a child covers the menu. */
export function handleMenuPointer(input: MenuPointerInput): void {
  if (menuPlace() === 'covered') return;
  applyMenuStep(mainMenuPick(menuState, input.key));
}

/** The request badge's part of the notices batch listener: a batch that flips whether a request
 *  waits repaints an open menu. */
export function followRequestBadge(badged: boolean): void {
  if (badged !== menuBadged) {
    menuBadged = badged;
    if (menuView?.visible) renderMenu();
  }
}
