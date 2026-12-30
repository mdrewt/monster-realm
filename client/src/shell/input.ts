// shell/input — presses into the game: the keydown handler (`handleKeyDown`), the keyup handler
// (`handleKeyUp`), the pad poll of each frame (`pollPad`, which also works the session terminal
// and feeds a waiting Pad cell of Controls, asks for an on-screen keyboard when A is pressed on a
// focused text field, hands the pad to the page's own keyboard while that is open, and leaves the
// pad alone while a request to the shell is pending, the shell's overlay is open or, in the desktop
// shell, the window is not in front), what the window
// gaining the focus does to held input (`padWindowFocused`), the pointer's press path (`pointerPress`,
// `pointerTop`), the router's context and the effects it applies (`routeCtx`,
// `applyRouterEffect`) and the Controls capture seam (`controlsCapture`,
// `cancelControlsCapture`). Only this module assigns the world canvas,
// the pointer source, the world prompt's painter and the pad's terminal phase: `main()` mounts the
// first three at boot through `mountWorldCanvas`, `mountPointerSource` and `mountWorldPrompt`, and
// the pad poll alone writes the phase. `main.ts` registers the `window` key listeners over
// `handleKeyDown` and `handleKeyUp` and its `focus` listener over `padWindowFocused`, calls
// `pollPad` and ticks the router through `routeCtx` and `applyRouterEffect` in the frame loop,
// builds the pointer source over `pointerTop`, `pointerPress` and the capture seam, hands
// `cancelControlsCapture` to the Controls view, and reads `worldCanvasEl` to style the canvas, to
// give the pointer source its canvas and for its focus returns. Module scope declares its
// functions, a selector constant, the pad's gate and four `let` bindings: at import it registers
// no listener, writes nothing to the document and resolves no catalog string.

import { accelForCode, isBindableCode } from '../input/bindings';
import type { ButtonEdge, VButton } from '../input/buttons';
import { learnKey } from '../input/glyphs';
import { isChord } from '../input/keyboardSource';
import { createPadGate } from '../input/padGate';
import type { PointerSource, PointerTop } from '../input/pointerSource';
import {
  ACCEL_PATHS,
  type AccelPath,
  accelDecision,
  isEditableTextField,
  type MenuAccel,
  outsideGameScreen,
  ownership,
  type RouteContext,
  type RouterEffect,
  routerConsumes,
  typingKey,
} from '../input/router';
import { overlayOpen } from '../platform/overlay';
import { battleButton, outcomeOnTop } from '../ui/battlePolicy';
import { popToBase } from '../ui/contextStack';
import {
  type CaptureTarget,
  outcomeText,
  type PadTarget,
  type SlotTarget,
} from '../ui/controlsModel';
import { battleHoldButtons } from '../ui/screens/battleScreen';
import { mainMenuPick, mainMenuStep } from '../ui/screens/mainMenuScreen';
import { type CaptureResult, captureStep, padCaptureStep } from '../ui/screens/optionsScreen';
import { sessionPadOp } from '../ui/sessionModel';
import { openProfile, sessionModelState } from './account';
import { resultsAwaitDrain, tacticalOwnsStart, tacticsBattle } from './battleFrame';
import { downloadBugBundle } from './bugReport';
import { applyStack, dispatch } from './commands';
import { DESKTOP_SHELL } from './config';
import { dismissErrorToast, route } from './feedback';
import {
  contextStack,
  focusInsideHiddenSubtree,
  inHiddenSubtree,
  menuPlace,
  movementGate,
  outcomeShownAtMs,
  screenHost,
  syncStack,
  upperIds,
} from './frames';
import {
  applyBindings,
  applyPadBindings,
  bindings,
  held,
  inputRouter,
  installPointerRelease,
  keyboard,
  navHeldCodes,
  noteInputSource,
  noteNavHeld,
  pad,
  padBindings,
  releaseAllInput,
  releaseHeldInput,
  releaseNavHeld,
} from './inputState';
import { worldPort } from './interact';
import { applyMenuStep, menuState, openMenu, profileSectionOf, signInGateView } from './menu';
import { jump, releaseIfLetGo, releaseOnFocusLoss, sendIntent } from './movement';
import {
  askForKeyboard,
  duringPadPress,
  keyboardPending,
  letGoOfPad,
  padKeyboard,
} from './padTyping';
import { screenCtx } from './screenContext';
import { toastControls } from './screens';
import { identity, sessionGateBlocks } from './session';
import { boxView, controlsView, errorOverlayView, profileView, sessionView } from './views';

// Where focus goes when typing stops: the first control in the field's frame that is shown,
// enabled and not itself a text field, so the frame's focus trap keeps it and the next Escape
// routes as Start. In Profile with a two-step confirm armed it is that confirm's No instead: the
// first control after the name field may be the confirm's Yes, and a confirm defaults to No.
const STOP_TYPING_TARGETS = 'button, select, input, textarea, [tabindex]:not([tabindex="-1"])';
function stopTyping(field: HTMLElement): void {
  const root = field.closest('[aria-modal="true"]');
  const armedNo =
    profileView !== undefined && root === profileView.sectionRoot && profileView.armed
      ? profileView.defaultRow()
      : undefined;
  const next =
    armedNo ??
    [...(root?.querySelectorAll<HTMLElement>(STOP_TYPING_TARGETS) ?? [])].find(
      (el) =>
        typingKey(el, { code: 'Escape' }) === undefined &&
        !el.hasAttribute('disabled') &&
        !inHiddenSubtree(el),
    );
  field.blur();
  next?.focus();
}

// What the router needs to know: whether the world takes input, the nav frame (a nav-capable
// screen on top, else the main menu, on top or covered by a legacy frame) plus the clock its
// auto-repeat and hold edges run on, the top frame's hold-capable buttons, and its adapter.
export const routeCtx = (): RouteContext => {
  const worldActive = movementGate(); // the stack as the keydown's opening sync left it
  const place = menuPlace();
  const now = performance.now();
  let nav: RouteContext['nav'];
  if (screenHost.takesNav(contextStack)) {
    nav = { covered: false, now, screen: true };
  } else if (place !== 'absent') {
    nav = { covered: place === 'covered', now };
  }
  return {
    worldActive,
    nav,
    hold: battleHoldButtons(contextStack, tacticsBattle?.clearPlanHoldable === true),
    // The battle's own rules first (Start opens the menu over it, A continues its outcome).
    screen: (btn) => {
      // ts-6b-7.3: while the results wait for the shell's playback, A, B and Start skip it — none of
      // them continues an outcome the player has not been shown yet.
      if (
        resultsAwaitDrain !== null &&
        outcomeOnTop(contextStack) &&
        (btn.button === 'A' || btn.button === 'B' || btn.button === 'Start')
      ) {
        tacticsBattle?.skip();
        return 'consumed';
      }
      // Every button ends the Monsters frame's last outcome line (qf-2), as it ends the screen's.
      boxView?.clearOutcome();
      const sheetWas = screenHost.sheetOpen;
      const result =
        battleButton(
          contextStack,
          btn,
          outcomeShownAtMs === null ? undefined : performance.now() - outcomeShownAtMs,
          tacticalOwnsStart(),
        ) ??
        screenHost.button(contextStack, btn, screenCtx, identity === '' ? undefined : worldPort);
      // The world sheet opening or closing is a frame edge for held input (B14): no walk or
      // D-pad repeat straddles it.
      if (screenHost.sheetOpen !== sheetWas) {
        held.clear();
        inputRouter.resetRepeat();
      }
      return result;
    },
  };
};

// Apply one router effect to the movement seam, the menu, or a screen command.
export const applyRouterEffect = (effect: RouterEffect): void => {
  switch (effect.kind) {
    case 'dirDown':
      // A press is a Face, sent at once and ungated by the hold threshold: game-core turns a
      // character that does not face the direction and steps one that does, when it applies the
      // input (the client never works out which). Dual-key dedup: the router reports every press at the
      // world, so a second key or source for an already-held dir sends nothing (pure not-emit).
      if (!held.isHeld(effect.dir)) sendIntent({ Face: effect.dir });
      held.press(effect.dir, performance.now()); // mark held (stamped) so the frame loop continues it with a Step once hold-committed
      break;
    case 'dirUp':
      held.release(effect.dir); // a still-held key falls back to the most-recent (M8.6c)
      releaseIfLetGo(); // the last direction let go sends the release at once
      break;
    case 'jump':
      jump(); // Jump does not hold-repeat
      break;
    case 'nav':
      applyMenuStep(mainMenuStep(menuState, effect.input));
      break;
    case 'command':
      // A screen's command answers on its frame's line: the Monsters sheet's (qf-2).
      void dispatch(
        effect.command,
        upperIds().at(-1) === 'boxView' ? boxView?.feedbackLine() : undefined,
      );
      break;
    default:
      effect satisfies never;
  }
};

// Route one edge and apply its effects; true when the router consumed it.
const routeEdge = (edge: ButtonEdge): boolean => {
  const { consumed, effects } = inputRouter.route(edge, routeCtx());
  for (const effect of effects) applyRouterEffect(effect);
  return consumed;
};

// An accelerator press (CTL11A.1, CTL11A.2): refused, Start on its own screen, or its canonical
// menu path opened from the base.
const runAccel = (accel: MenuAccel): void => {
  const decision = accelDecision(accel, contextStack);
  switch (decision.kind) {
    case 'denied':
      break;
    case 'start': {
      // Profile's two accelerators share its frame (uif-16b): the one whose section does not hold
      // the cursor moves it there (from the other section, the Close row or the page); pressed
      // with the cursor already in its own section it is Start, like every other.
      const section = profileSectionOf(ACCEL_PATHS[accel].tab);
      if (section !== undefined && profileView?.sectionOf(document.activeElement) !== section) {
        profileView?.focusSection(section);
      } else {
        routeEdge({ button: 'Start', down: true });
      }
      break;
    }
    case 'open':
      openAccelPath(decision.path);
      break;
    default:
      decision satisfies never;
  }
};

// Pop to the base, open the menu and pick each entry of `path`, so the menu stays beneath the leaf
// with its cursor on it. Over a battle the menu opens read-only and a disabled entry only shows its
// reason (CTL6C.3).
const openAccelPath = (path: AccelPath): void => {
  // The sign-in gate holds the screen: no entry is reachable behind it.
  if (signInGateView() !== undefined) return;
  // The menu's screens read store state keyed by identity, which is '' before join. Profile's
  // sections read none that matters there (`ownAccount('')` and `player('')` are undefined, and
  // every command is refused without a live link) and a failed first sign-in shows it before
  // join, so C alone opens it there, on Account, with no menu beneath.
  if (identity === '') {
    if (path.frame === 'profileView' && profileSectionOf(path.tab) === 'account') {
      openProfile('account');
    }
    return;
  }
  applyStack(contextStack, popToBase(contextStack));
  // A frame the pop could not take (a server-owned one) stays on top: the menu never opens over it.
  if (contextStack.length > 1) return;
  openMenu(); // pushes the menu before the leaf it opens
  for (const key of path.menu) applyMenuStep(mainMenuPick(menuState, key), path.tab);
};

// The slot or Pad cell of Controls waiting for a press, while that frame is the top one; else null.
export const controlsCapture = (): CaptureTarget | null => {
  const top = contextStack[contextStack.length - 1];
  if (top.kind !== 'screen' || top.id !== 'controlsView') return null;
  return controlsView?.capturing ?? null;
};

// End the capture in the screen: its B while a slot waits (real keys never reach it then). The
// host repaints, so the rows show the table as it is now.
const endControlsCapture = (): void => {
  screenHost.button(contextStack, { button: 'B', repeat: false }, screenCtx);
};

// The one outcome path of a capture, a key's or a pad button's: a refused press keeps the capture
// waiting with its reason as a hint on the frame's strip; any other ends it, its line a toast, and
// a changed table is applied and saved through `apply`.
const settleControlsCapture = <T>(step: CaptureResult<T>, apply: (next: T) => boolean): void => {
  if (!step.done) {
    // Ahead of the hint, which is the announcement that must last.
    controlsView?.refreshPrompt();
    route('controls-refused', step.text, (hint) => controlsView?.showHint(hint));
    return;
  }
  if (step.bindings === undefined) toastControls('controls-cancelled', step.text);
  else if (apply(step.bindings)) toastControls('controls-saved', step.text);
  else toastControls('controls-save-failed', step.text, false);
  endControlsCapture();
};

// A key pressed while `target` waits for one (CTL12.2): any key is taken, Escape, Enter and
// Backspace included, before any other path can read it. A refused key keeps the slot waiting.
const captureControlsKey = (target: SlotTarget, e: KeyboardEvent): void => {
  const step = captureStep(bindings, target, e);
  if (step.prevent) e.preventDefault();
  settleControlsCapture(step, applyBindings);
  // The key's OS repeats are not presses of its new button, nor of whatever has the focus next.
  if (step.prevent) noteNavHeld(e.code);
};

// The ways out that bind nothing (the Cancel chip, Escape on a Pad cell, the pad's B on a Key cell,
// the pointer's B): a capture ends unchanged. Nothing happens unless a slot is waiting.
export const cancelControlsCapture = (): void => {
  syncStack();
  if (controlsCapture() === null) return;
  toastControls('controls-cancelled', outcomeText({ kind: 'cancelled' }));
  endControlsCapture();
};

// The pointer source (ctl-15): built at boot on #game-screen, it only presses virtual buttons.
let pointerSource: PointerSource | null = null;
// The world prompt's paint (uif-12), set at boot: a pointer press repaints the world sheet at once,
// because the pointer source's seek reads the row cursor from the DOM right after each press.
let paintWorldPrompt: (() => void) | null = null;

// The press path of the sources that only press (the pointer, the pad): their edges through the
// router in order, the stack synced on both sides as a keydown does. Like a key press it is dead
// while the session terminal shows (false then). An edge whose routing throws does not stop the
// later ones (a release among them would otherwise leave its direction held); the first error is
// rethrown once every edge has routed.
// `stop`, read after each edge, ends the routing early: the later edges are not routed, and the
// caller owes the release of whatever they held. An edge `take` answers true for is the caller's:
// it is not routed.
const pressEdges = (
  edges: readonly ButtonEdge[],
  stop?: () => boolean,
  take?: (edge: ButtonEdge) => boolean,
): boolean => {
  if (sessionGateBlocks()) return false;
  syncStack();
  try {
    let failure: { readonly err: unknown } | undefined;
    for (const edge of edges) {
      try {
        if (take?.(edge) !== true) routeEdge(edge);
      } catch (err) {
        failure ??= { err };
      }
      if (stop?.() === true) break;
    }
    if (failure !== undefined) throw failure.err;
  } finally {
    syncStack();
  }
  return true;
};

// One pointer press: the button's down and up edges. None while the shell's overlay is open: a touch
// that began before it opened can still fire until `pollPad` lets it go on the next frame.
export const pointerPress = (button: VButton): void => {
  if (overlayOpen()) return;
  const routed = pressEdges([
    { button, down: true },
    { button, down: false },
  ]);
  if (!routed) return;
  // After the press, not in the finally: a paint error must never mask the router's own.
  paintWorldPrompt?.();
};

// What a click can reach: the canvas only at the bare world base (an open world sheet would take A
// as Accept or a pick), a row only in a screen or prompt frame. Nothing while the shell's overlay is
// open, so a hover or a wheel then asks for no press that `pointerPress` would drop.
export const pointerTop = (): PointerTop => {
  if (overlayOpen()) return 'other';
  const top = contextStack[contextStack.length - 1];
  if (contextStack.length === 1 && top.kind === 'world') {
    return screenHost.sheetOpen ? 'other' : 'world';
  }
  return top.kind === 'screen' || top.kind === 'prompt' ? 'frame' : 'other';
};

// Router-consumed keys (the D-pad, Space) carry native browser defaults (page scroll) that
// MUST be cancelled on the handler's EARLY-RETURN paths too — an open overlay makes the
// document taller than the viewport-sized canvas, so those defaults scroll the game out from
// under the player. Each OS key-repeat keydown carries its own default, so suppressing only
// the first one would leave a held arrow key scrolling on every repeat tick. A chord, or a key
// the focused element owns (typing, a button's Space), is never cancelled.
const suppressNativeMovementDefault = (e: KeyboardEvent): void => {
  const button = keyboard.buttonFor(e.code);
  if (
    button !== undefined &&
    routerConsumes(button) &&
    !isChord(e) &&
    ownership(e.target, e, gameScreenEl()) === 'router'
  )
    e.preventDefault();
};

export let worldCanvasEl: HTMLElement | null = null;
// The game screen, read per key so a page that gains or lacks the shell is read as it is now.
const gameScreenEl = (): HTMLElement | null => document.getElementById('game-screen');

const onKeyDown = (e: KeyboardEvent): void => {
  // Every press teaches the keycap what this layout types on that key (CTL12.5).
  learnKey(e.code, e.key, e);
  // Focus outside the game screen (and not on <body>) leaves every key to the browser (CTL11B.1).
  if (outsideGameScreen(e.target, gameScreenEl())) return;
  // The session terminal outranks every input path — checked FIRST,
  // before the typing branch, the menu intercept and the router.
  // Suppress the native default (not a bare return) so a held arrow does not scroll on key-repeat.
  // biome-ignore format: keep the session gate a single line.
  if (sessionGateBlocks()) { suppressNativeMovementDefault(e); return; }
  // Ctrl/Alt/Meta chords belong to the browser (Ctrl+P prints): no hotkey, no movement and
  // no preventDefault. Before every hotkey below, so no letter branch can claim one.
  if (isChord(e)) return;
  if (e.repeat) {
    // ignore OS key-repeat (the frame loop sends a held key's steps) — but still cancel its default
    suppressNativeMovementDefault(e);
    if (navHeldCodes.has(e.code)) e.preventDefault();
    return;
  }
  // Controls is waiting for a key (CTL12B.1): this press is the capture's, ahead of
  // every path below, so Escape, Enter and Backspace can be bound like any key. The one exception
  // is the Cancel chip's own activation key (Enter or Space with the chip focused): it presses
  // the chip, so a capture can always be left from the keyboard. While a Pad cell waits for a pad
  // button, the keyboard reaches only Escape (a cancel) and the Cancel chip; every other key is
  // ignored, its default cancelled unless the browser owns it (Tab, F5).
  const capture = controlsCapture();
  if (capture !== null) {
    const pressesChip =
      controlsView?.isCancelChip(e.target) === true &&
      ownership(e.target, e, gameScreenEl()) === 'target';
    if (pressesChip) return;
    if (capture.slot !== 'pad') {
      captureControlsKey(capture, e);
    } else if (e.code === 'Escape' || isBindableCode(e.code)) {
      // Its OS repeats are cancelled too, until the keyup (a held PageDown would scroll).
      e.preventDefault();
      noteNavHeld(e.code);
      if (e.code === 'Escape') cancelControlsCapture();
    }
    return;
  }
  // a press can arrive INSIDE the stale-focus window, before the frame edge has run — heal
  // first, so the typing branch and every screen opened below see the healed focus.
  if (focusInsideHiddenSubtree()) worldCanvasEl?.focus();
  // An Escape that cancels an IME composition is the IME's: not prevented and not routed, and kept
  // from the field's own Escape listener, which would close the frame and drop the draft. Before
  // the accelerators: a remap can bind Escape to one.
  if (e.code === 'Escape' && (e.isComposing || e.keyCode === 229)) {
    e.stopPropagation();
    return;
  }
  // The two keys a focused field releases keep their typing meaning whatever the table binds
  // them to (design §3): Escape stops typing, Enter commits.
  const typing = typingKey(e.target, e);
  // An accelerator is decided through the live table (a cleared one does nothing). A key the
  // focused element owns is never one: a remap can put an accelerator on a letter, Space or Enter,
  // and that key must still type into a field and press a focused button. Nor is a typing key
  // (CTL6B.5).
  const accel =
    typing === undefined && ownership(e.target, e, gameScreenEl()) === 'router'
      ? accelForCode(bindings, e.code)
      : undefined;
  // The F9 accelerator downloads the local bug bundle; F8 dismisses the error overlay: EARLY
  // (before the menu and the router) so they work under any overlay.
  if (accel === 'F9') {
    downloadBugBundle();
    noteNavHeld(e.code);
    e.preventDefault();
    return;
  }
  if (accel === 'F8') {
    // Only preventDefault when the overlay is actually visible (non-blocking otherwise).
    if (errorOverlayView?.visible) {
      dismissErrorToast();
      noteNavHeld(e.code);
      e.preventDefault();
    }
    return;
  }
  // Typing mode (CTL6B.5): Escape in the focused text field stops typing. Focus leaves the field,
  // its text stays, and the view's own Escape (a close) never runs; the next Escape is Start. A
  // stale target (focus already healed away from a closed frame's field) is not typing.
  if (
    typing === 'stopTyping' &&
    e.target instanceof HTMLElement &&
    e.target === document.activeElement
  ) {
    stopTyping(e.target);
    noteNavHeld(e.code);
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  // Enter in a field commits: it presses A there, never the button or accelerator a remap put on
  // Enter (after A := K the field types K, so Enter is the only key left to commit with).
  if (typing === 'commit') {
    if (routeEdge({ button: 'A', down: true })) {
      noteNavHeld(e.code);
      e.preventDefault();
    }
    return;
  }
  // This key's button edges, computed once: KeyboardSource reads a second keydown of a code it
  // holds as a lost keyup, so the event is routed at exactly one site.
  let edges: readonly ButtonEdge[] | undefined;
  const keyEdges = (): readonly ButtonEdge[] => {
    edges ??= keyboard.keydown(e);
    return edges;
  };
  // While the main menu or a nav-capable screen is the top frame the router drives it (the D-pad,
  // A, B, Y; held D-pad repeats come from the frame loop), so this precedes every movement and
  // accelerator path below. Unconsumed keys (accelerators) fall through, unrouted a second time.
  if (menuPlace() === 'top' || screenHost.takesNav(contextStack)) {
    let consumed = false;
    for (const edge of keyEdges()) consumed = routeEdge(edge) || consumed;
    if (consumed) {
      noteNavHeld(e.code);
      e.preventDefault();
      return;
    }
  }
  // An accelerator (ctl-11a): the router decides it over the stack.
  if (accel !== undefined) {
    noteNavHeld(e.code);
    e.preventDefault();
    runAccel(accel);
    return;
  }
  // The router owns the D-pad and Space from here: it swallows them while an overlay is open
  // (the page-scroll fix), walks or jumps at the world, and skips keys the target owns.
  if (edges !== undefined) return; // already routed at the menu intercept
  let consumed = false;
  for (const edge of keyEdges()) consumed = routeEdge(edge) || consumed;
  if (consumed) {
    // A press the world consumed (A opening the heal frame) cancels its OS repeats too.
    noteNavHeld(e.code);
    e.preventDefault();
  }
};
// Sync the context stack on both sides of every keydown: before, so a server overlay shown since
// the last frame (a battle, a dialogue) is pushed (clearing held) and a player view that closed
// itself is popped before this key routes; after, so whatever this key closed is off it at once.
export const handleKeyDown = (e: KeyboardEvent): void => {
  pointerSource?.keyPressed(); // the keyboard drives now: the mouse's hover mark goes (CTL15.4)
  try {
    syncStack();
    onKeyDown(e);
  } finally {
    syncStack();
  }
};

// A release ends a hold only when the last key or source holding that direction lets go. Synced
// first, as a keydown is: a gate read does not sync (so-2).
export const handleKeyUp = (e: KeyboardEvent): void => {
  releaseNavHeld(e.code);
  syncStack();
  for (const edge of keyboard.keyup(e)) routeEdge(edge);
};

// What the session terminal shows: not up, its first step, or its armed confirm step.
type TerminalPhase = 'closed' | 'open' | 'armed';
const terminalPhase = (): TerminalPhase => {
  if (!sessionGateBlocks()) return 'closed';
  return sessionModelState.confirmPending ? 'armed' : 'open';
};
/** The terminal's phase at the last pad poll. */
let padPhase: TerminalPhase = 'closed';

// The session terminal has opened, closed, armed or disarmed its confirm step since the last poll:
// this frame only records the new phase, then lets everything held go (the pad is read first), so a
// button held through the change acts only once released and pressed again. A close lets only the
// pad go: a key pressed since is a press of the game's. A terminal that comes up covers the field of
// the page's own keyboard, which closes.
const letGoAtPhaseChange = (phase: TerminalPhase): void => {
  padPhase = phase;
  if (phase === 'closed') {
    letGoOfPad();
  } else {
    padKeyboard.close();
    releaseAllInput();
  }
};

// The pad under the session terminal, outside the router: the D-pad and the stick move over its
// buttons, A chooses, and every other button and accelerator does nothing. Nothing held is let go
// between presses, or a stick flicked straight from Up to Down would stay latched;
// `letGoAtPhaseChange` lets everything go at each phase change instead. A press that changes the
// phase ends the poll, so no later edge of it lands on the step that press opened. A press made
// while focus is outside the game screen is read and dropped: it does not act once focus is back.
const pollTerminalPad = (phase: TerminalPhase): void => {
  const { edges } = pad.poll();
  if (outsideGameScreen(document.activeElement, gameScreenEl())) return;
  for (const edge of edges) {
    const op = edge.down ? sessionPadOp(edge.button) : null;
    if (op === null) continue;
    noteInputSource('pad');
    pointerSource?.keyPressed();
    sessionView?.applyRowOp(op);
    if (terminalPhase() !== phase) return;
  }
};

// The pad while a Pad cell of Controls waits: the frame takes the pad's `capture()` in place of a
// poll, so no pad press routes, and the press read goes to the capture. A press is ignored, as a key
// press is, while focus is outside the game screen. No release routes either: the releases
// `capture()` reads reach the first poll after the capture ends.
const pollPadCell = (capture: PadTarget): void => {
  const read = pad.capture();
  if (read === undefined) return;
  noteInputSource('pad');
  // An ignored press: the capture read already took it, so it owes nothing.
  if (outsideGameScreen(document.activeElement, gameScreenEl())) return;
  pointerSource?.keyPressed();
  // The same outcome path as a key's, over the pad table. The captured press owes no release,
  // and a bind rebinds the pad, so the button acts only once released and pressed again.
  settleControlsCapture(padCaptureStep(padBindings, capture, read), applyPadBindings);
};

// The pad while the page's own keyboard is open: every edge is the keyboard's and none routes, and
// an accelerator does nothing. What closes the keyboard lets go of the pad (`padKeyboard`'s
// `closed`), so the press that closed it acts nowhere else. The source is noted again after the
// press: Done's Enter reaches the page's key listeners as a key press does.
const pollKeyboardPad = (): void => {
  const { edges, accels } = pad.poll();
  if (accels.length === 0 && !edges.some((edge) => edge.down)) return;
  pointerSource?.keyPressed();
  padKeyboard.press(edges);
  noteInputSource('pad');
};

// A press of A with an editable text field focused, whichever view owns the field: a keyboard is
// asked for over it, the shell's or else the page's own, and the press is the keyboard's (true).
// The focus is read as the edge is reached, before anything routes it, so a press that opens a
// screen which then focuses a field asks nothing.
const askForField = (edge: ButtonEdge): boolean => {
  if (edge.button !== 'A' || !edge.down) return false;
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || !isEditableTextField(focused)) return false;
  askForKeyboard(focused);
  return true;
};

// The pad in the game: its edges and accelerators, with no terminal up and no Pad cell waiting.
// `capture` is the Controls slot that waits for a key, or null. A press is ignored, as a key press
// is, while focus is outside the game screen, and also while Controls waits for a key; inside the
// game screen a press of B also ends that capture unchanged. Everything held is let go in each case,
// so the press owes no release that could end another source's hold and acts only once released and
// pressed again. A release alone still routes, as a keyup does. Inside the game screen a pad press
// is a button press even with a text field focused, but for A: a press of A that finds an editable
// text field focused asks for a keyboard over that field (`askForField`) and routes
// nowhere. A press clears the pointer's hover mark and heals stale focus first, as a key press
// does; the edges route before the accelerators, inside `duringPadPress`, so a row whose A opens a
// field can ask too. An edge that starts a capture, leaves a keyboard request pending or opens the
// page's own keyboard ends the poll: no later edge or accelerator routes, and everything held is
// let go, so a button pressed in that same frame is a press of neither.
const pollGamePad = (capture: SlotTarget | null): void => {
  const { edges, accels } = pad.poll();
  const pressed = accels.length > 0 || edges.some((edge) => edge.down);
  // A press, even an ignored one, makes the keycaps the pad's; a release alone leaves them.
  if (pressed) noteInputSource('pad');
  if (!pressed) {
    if (edges.length > 0) pressEdges(edges);
    return;
  }
  const outside = outsideGameScreen(document.activeElement, gameScreenEl());
  if (outside || capture !== null) {
    releaseAllInput();
    if (!outside && edges.some((edge) => edge.button === 'B' && edge.down)) {
      pointerSource?.keyPressed();
      cancelControlsCapture();
    }
    return;
  }
  pointerSource?.keyPressed();
  if (focusInsideHiddenSubtree()) worldCanvasEl?.focus();
  const ended = (): boolean =>
    controlsCapture() !== null || keyboardPending() || padKeyboard.isOpen();
  try {
    if (edges.length > 0) duringPadPress(() => pressEdges(edges, ended, askForField));
  } finally {
    // A capture or a keyboard began: the edges the stop dropped owe releases, so everything held
    // is let go, even when an edge's routing threw.
    if (ended()) releaseAllInput();
  }
  if (ended()) return;
  if (accels.length === 0) return;
  // The edges' press path, else the frame, has just synced the stack; the sync after is a
  // keydown's, so whatever an accelerator closed is off the stack at once.
  try {
    for (const accel of accels) runAccel(accel);
  } finally {
    syncStack();
  }
};

// Whether the pad is another window's, the shell's keyboard's or the shell's overlay's to read. In
// the desktop shell the launcher can stand beside the game, and one press must act in one of them:
// a window that is not in front leaves the pad alone. A browser tab reads the pad whether or not
// it has the focus. A keyboard the shell was asked for takes the pad until the shell answers or
// the field loses the focus (`padTyping.ts`); it stands before the overlay, because the gate stops
// at the first reason that holds and this one must be asked on every frame of a focused window to
// see the focus leave. An open overlay of the shell's takes the pad wherever the bridge says so
// (`platform/overlay.ts`). Neither ever holds in a browser tab.
const padGate = createPadGate([
  ...(DESKTOP_SHELL ? [() => !document.hasFocus()] : []),
  keyboardPending,
  overlayOpen,
]);

// The game's window gained the focus. A window that is covered or minimised runs no frames, so no
// poll saw what the pad did meanwhile: in the desktop shell every button and key held is let go, as
// when the focus is lost, and a button down now acts only once released and pressed again. A touch
// goes on: it may be the one that brought the window to the front. In a browser nothing happens.
export const padWindowFocused = (): void => {
  if (!DESKTOP_SHELL) return;
  releaseHeldInput();
  releaseIfLetGo();
};

// The pad's turn in each animation frame. The page's own keyboard looks after itself first, whoever
// holds the pad: a field that can take no typing closes it. The gate is asked before anything reads
// the pad for a press: on the frame it first says the pad is elsewhere, and on every frame of an
// open overlay (which can open after another reason began), everything held is let go and the owed
// release is sent. On each other such frame the pad alone is read and let go, so nothing pressed
// meanwhile routes, types, works the terminal or feeds a capture. Otherwise one part takes the turn:
// the frame that finds the session terminal's phase changed lets go, a terminal that is up is worked
// by the pad, the page's own keyboard while open is, a waiting Pad cell of Controls is fed, and
// otherwise the pad plays the game.
export const pollPad = (): void => {
  padKeyboard.check();
  const gate = padGate.read();
  if (gate.elsewhere) {
    if (gate.began || overlayOpen()) releaseOnFocusLoss();
    else letGoOfPad();
    return;
  }
  const phase = terminalPhase();
  if (phase !== padPhase) {
    letGoAtPhaseChange(phase);
    return;
  }
  if (phase !== 'closed') {
    pollTerminalPad(phase);
    return;
  }
  if (padKeyboard.isOpen()) {
    pollKeyboardPad();
    return;
  }
  const capture = controlsCapture();
  if (capture?.slot === 'pad') {
    pollPadCell(capture);
    return;
  }
  pollGamePad(capture);
};

// --- the owner functions main.ts calls ---------------------------------------------------------

/** Mount the world canvas `main()` finds in the world mount at boot, or `null` when the mount holds
 *  none: a press made while focus is stranded in a hidden subtree focuses it. */
export function mountWorldCanvas(el: HTMLElement | null): void {
  worldCanvasEl = el;
}

/** Mount the pointer source `main()` builds over the game screen: a key or pad press clears its
 *  hover mark, and letting go of everything held (`releaseAllInput`) ends its touch. */
export function mountPointerSource(source: PointerSource): void {
  pointerSource = source;
  installPointerRelease(() => source.letGo());
}

/** Mount the world prompt's painter `main()` builds: a routed pointer press repaints the world
 *  sheet at once. */
export function mountWorldPrompt(paint: () => void): void {
  paintWorldPrompt = paint;
}
