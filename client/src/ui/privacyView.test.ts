// @vitest-environment happy-dom
//
// ui/privacyView.test.ts — the privacy surface's DOM shell (rb-52, PRV1-3/PRV1-4;
// ADR-0231 Amendment A2).
//
// ★ SOURCE OF TRUTH — the PROMOTED RESIDUAL, quoted verbatim. Section `rb-52` of
// `specs/monster-realm-v2/M-residual-backlog.spec.md` (source slice m22-s8, residual
// R-m22-s8-X10):
//   "[PRV1-3/PRV1-4 UI surface] WHEN the player opens the privacy surface THE CLIENT SHALL
//    expose reachable delete/cancel controls wired to `conn.reducers` and render the distinct
//    terminal notice once `terminal_at_ms` is `Some`."
//
// Design record: `docs/adr/0231-client-privacy-cores-request-wide-chunk-assembly.md`,
// Amendment A2 (A2-D2 constructed shell, A2-D3 native button anchor, A2-D4 hide() disarms,
// A2-D6 the ROW route, A2-D7 the pinned disclosure).
//
// THE TERMINAL NOTICE is read from the en catalog (`privacy.notice.terminal`): 21r-b2 moved the
// sentence into the i18n catalog and removed the `PRIVACY_TERMINAL_NOTICE` export. The read is
// asserted to be a string when this file loads, so a missing or misspelt key fails loudly instead
// of turning the `.not.toBe` checks below vacuous. The disclosure is still imported raw from
// `ui/privacyBanner.ts`.
//
// ★ THE ONE THING THIS FILE EXISTS FOR — REACHABILITY IS VISIBILITY, NOT CLICKABILITY.
//   The `ensureElement` idiom both constructed shells use sets `display:none` on EVERY node it
//   creates, and `ui/claimView.ts` never un-hides its buttons. MEASURED CONSEQUENCE: a
//   programmatic `.click()` on such a button fires its handler in happy-dom AND in Chromium
//   while a human sees nothing at all. A suite that only clicks therefore certifies an
//   invisible surface as "reachable". So EVERY control assertion below walks the ancestor
//   chain first (the `focusInsideHiddenSubtree` idiom `client/src/main.ts` already ships),
//   asserts a non-empty accessible label, asserts `disabled` mirrors the view model, and only
//   THEN clicks. `RB52V-WALK-BITES` proves the walk is not vacuous by showing it reporting a
//   REAL hidden ancestor before the overlay is opened.
//
// NO regex literal and no `new RegExp(...)` anywhere (Semgrep bans the latter repo-wide and
// matches comment text; the former blinds this repo's own comment strippers). String scanning
// is indexOf/split only. NO numeric duplicate of the grace window: every value is synthetic.
// NO `innerHTML` — DOM reads are `textContent` only.
//
// uif-16b (UIF16B.1-UIF16B.4) — THE OVERLAY IS NOW A SECTION. PrivacyView is Profile's Privacy
// section: no a11y of its own (ProfileView owns the one dialog), no `mr-frame`/`mr-shell`
// (`mr-button-rows`), `h2#privacy-title.mr-section-header` leads it, and the close anchor
// `#privacy-close-btn` RETIRES (the frame's `#profile-close-btn` replaces it). Its place as the
// reseat target goes to the new optional `fallbackRow` handler (main.ts wires the frame's Close):
// a render that hides/disables the FOCUSED control while the confirm is not armed seats it, never
// the section's first action. `applyRowOp` retires (the frame walks the one column; the `walk`
// helper below is the frame's rule over this section alone). The close-anchor tests
// (RB52V-FOCUS-ANCHOR, RB52V-ANCHOR-NEVER-DISABLED) are replaced by section-level equivalents
// here and by ui/profileView.test.ts UIF16B.3's every-phase anchor matrix (Close as the fallback).
// Every view here is built with `fallbackRow` pointing at a stand-in for the frame's Close: a
// button OUTSIDE the section (`#frame-close-standin`).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CATALOG_EN } from './i18n/catalog.en';
import { closeOverlayA11y } from './overlayA11y';
import { OVERLAY_IDS } from './overlayRegistry';
import {
  buildPrivacyViewModel,
  PRIVACY_PSEUDONYMIZATION_DISCLOSURE,
  type PrivacyViewModel,
} from './privacyBanner';
import {
  type DeletionCountdown,
  deriveDeletionCountdown,
  PRIVACY_INITIAL,
  type PrivacyEvent,
  type PrivacyModelState,
  privacyStep,
  SERVER_ALREADY_DELETED_MESSAGE,
} from './privacyModel';
import { PrivacyView, type PrivacyViewHandlers } from './privacyView';
import { type RowOp, type RowSection, walkSection } from './screens/profileScreen';

/** The frame's Close, stood in for: a button OUTSIDE the section that `fallbackRow` returns. */
const FALLBACK_ID = 'frame-close-standin';
function fallbackStandin(): HTMLButtonElement {
  const found = document.getElementById(FALLBACK_ID);
  if (found instanceof HTMLButtonElement) return found;
  const btn = document.createElement('button');
  btn.id = FALLBACK_ID;
  btn.type = 'button';
  btn.textContent = 'Close';
  document.body.appendChild(btn);
  return btn;
}

/** A section built the way main.ts builds it: the spies plus the frame's Close as fallbackRow. */
function makePrivacyView(handlers: Record<string, unknown>): PrivacyView {
  return new PrivacyView({
    ...(handlers as unknown as PrivacyViewHandlers),
    fallbackRow: () => fallbackStandin(),
  });
}

/** uif-16b: the frame's one-token rule over THIS section alone (`walkSection` over its
 *  RowSection, a pressed button clicked). The token-once memo is the frame's
 *  (ui/profileView.test.ts UIF16B.2). */
function walk(section: RowSection, op: RowOp): void {
  const press = walkSection(section, document.activeElement, op);
  if (press instanceof HTMLButtonElement) press.click();
}

function sweepA11y(): void {
  for (const id of OVERLAY_IDS) closeOverlayA11y(id, null);
}

/** PRV1-4's distinct terminal notice — the en catalog entry, asserted to be a string (client specs
 *  are not typechecked, so a mistyped key would otherwise read `undefined`). */
const PRIVACY_TERMINAL_NOTICE: string = (() => {
  const value = (CATALOG_EN as unknown as Readonly<Record<string, unknown>>)[
    'privacy.notice.terminal'
  ];
  if (typeof value !== 'string') {
    throw new Error("catalog.en has no plain-string entry for 'privacy.notice.terminal'");
  }
  return value;
})();

// ---------------------------------------------------------------------------
// Element ids — the CONTRACT, spelled once. These are runtime-CONSTRUCTED (A2-D2):
// `client/index.html` declares none of them.
// ---------------------------------------------------------------------------

const OVERLAY_ID = 'privacy-overlay';
const TITLE_ID = 'privacy-title';
const STATUS_ID = 'privacy-status';
const NOTICE_ID = 'privacy-notice';
const DISCLOSURE_ID = 'privacy-disclosure';
const CONFIRM_ID = 'privacy-confirm';
// uif-16b: the retired close anchor's id, kept only to assert its ABSENCE.
const RETIRED_CLOSE_BTN_ID = 'privacy-close-btn';
const DELETE_BTN_ID = 'privacy-delete-btn';
const CONFIRM_BTN_ID = 'privacy-confirm-btn';
const CONFIRM_CANCEL_BTN_ID = 'privacy-confirm-cancel-btn';
const CANCEL_BTN_ID = 'privacy-cancel-btn';
const EXPORT_BTN_ID = 'privacy-export-btn';
// rb-53: the download control and its status line. Both ids are PREFIX-FREE of
// every id above — `privacy-export-status` is not a prefix of `privacy-export-btn` and neither
// is a prefix of the other — so a substring-based census cannot confuse the two export nodes.
const DOWNLOAD_BTN_ID = 'privacy-download-btn';
const EXPORT_STATUS_ID = 'privacy-export-status';
// The control that removes the player from this world, and its own confirm.
const UNBIND_BTN_ID = 'privacy-unbind-btn';
const UNBIND_PROMPT_ID = 'privacy-unbind-prompt';
const UNBIND_CONFIRM_BTN_ID = 'privacy-unbind-confirm-btn';
const UNBIND_KEEP_BTN_ID = 'privacy-unbind-keep-btn';

/** Every id the shell owns, so a census can assert none of them leaked into index.html and
 *  every one of them really exists after construction. */
// uif-16b (named roster change): 14 -> 13 ids, `privacy-close-btn` retired (the frame's Close).
const ALL_PRIVACY_IDS: readonly string[] = [
  OVERLAY_ID,
  TITLE_ID,
  STATUS_ID,
  NOTICE_ID,
  DISCLOSURE_ID,
  CONFIRM_ID,
  DELETE_BTN_ID,
  CONFIRM_BTN_ID,
  CONFIRM_CANCEL_BTN_ID,
  CANCEL_BTN_ID,
  EXPORT_BTN_ID,
  DOWNLOAD_BTN_ID,
  EXPORT_STATUS_ID,
  UNBIND_BTN_ID,
  UNBIND_PROMPT_ID,
  UNBIND_CONFIRM_BTN_ID,
  UNBIND_KEEP_BTN_ID,
];

// ---------------------------------------------------------------------------
// Fixtures. Synthetic values only.
// ---------------------------------------------------------------------------

const RB52_GRACE_MS = 90_000n;
const RB52_NOW_EARLY_MS = 30_000n;
const RB52_NOW_LATE_MS = 60_000n;

const RB52_TERMINAL_REJECT_MESSAGE =
  'cancel-account-deletion: this account has already been permanently deleted';
const RB52_PLAIN_REJECT_MESSAGE = 'request-data-export: export is rate limited, try later';

function rb52Countdown(
  status: string | undefined,
  requestedAtMs: bigint | undefined,
  terminalAtMs: bigint | undefined,
  nowMs: bigint,
): DeletionCountdown {
  return deriveDeletionCountdown({
    status,
    deletionRequestedAtMs: requestedAtMs,
    terminalAtMs,
    nowMs,
    graceMs: RB52_GRACE_MS,
  });
}

const RB52_ACTIVE = rb52Countdown('Active', undefined, undefined, RB52_NOW_EARLY_MS);
const RB52_GRACE = rb52Countdown('PendingDeletion', 0n, undefined, RB52_NOW_EARLY_MS);
const RB52_GRACE_LATER = rb52Countdown('PendingDeletion', 0n, undefined, RB52_NOW_LATE_MS);
/** ★ `terminalAtMs: 0n` — a VALID `Option<i64>` marker that a truthiness test reads as absent. */
const RB52_TERMINAL = rb52Countdown('PendingDeletion', 0n, 0n, RB52_NOW_LATE_MS);

function rb52State(events: readonly PrivacyEvent[]): PrivacyModelState {
  let state: PrivacyModelState = PRIVACY_INITIAL;
  for (const event of events) state = privacyStep(state, event).next;
  return state;
}

/** The state an already-erased account reaches with NO interaction at all: one
 *  `account-changed` carrying the terminal row. Built by RUNNING the model, never by writing
 *  `notice` by hand — `account-changed` does not write `notice`, and that is the whole point. */
const TERMINAL_ROW_STATE = rb52State([{ kind: 'account-changed', countdown: RB52_TERMINAL }]);
/** The SECOND route: a cancel the server refused because the account is already gone. */
const REJECTED_CANCEL_STATE = rb52State([
  { kind: 'account-changed', countdown: RB52_GRACE },
  { kind: 'cancel-deletion-requested', hasLiveConnection: true },
  { kind: 'request-failed', which: 'cancel', message: RB52_TERMINAL_REJECT_MESSAGE },
]);

/** Every reachable phase x notice x confirm shape, each REACHED by running events (the world-link
 *  rows are literals: `privacyModel.test.ts` proves that events reach them). */
const RB52_MATRIX: ReadonlyArray<readonly [string, PrivacyModelState]> = [
  ['dark: no account row yet', PRIVACY_INITIAL],
  ['active', rb52State([{ kind: 'account-changed', countdown: RB52_ACTIVE }])],
  ['grace', rb52State([{ kind: 'account-changed', countdown: RB52_GRACE }])],
  ['terminal, from the ROW', TERMINAL_ROW_STATE],
  [
    'active + delete armed',
    rb52State([{ kind: 'account-changed', countdown: RB52_ACTIVE }, { kind: 'delete-requested' }]),
  ],
  [
    'grace + disconnected',
    rb52State([
      { kind: 'account-changed', countdown: RB52_GRACE },
      { kind: 'cancel-deletion-requested', hasLiveConnection: false },
    ]),
  ],
  [
    'grace + a plain server rejection',
    rb52State([
      { kind: 'account-changed', countdown: RB52_GRACE },
      { kind: 'export-requested', hasLiveConnection: true },
      { kind: 'request-failed', which: 'export', message: RB52_PLAIN_REJECT_MESSAGE },
    ]),
  ],
  ['grace + a REJECTED cancel', REJECTED_CANCEL_STATE],
  ['terminal + world link', { ...TERMINAL_ROW_STATE, worldLinked: true }],
  [
    'dark + world link + unbind armed',
    { ...PRIVACY_INITIAL, worldLinked: true, confirm: 'unbind-armed' },
  ],
  [
    'dark + world link + unbind in flight',
    { ...PRIVACY_INITIAL, worldLinked: true, inFlight: 'unbind' },
  ],
];

/** A synthetic view model, for the tests that need an arbitrary enabled/label combination
 *  rather than a modelled one. The COPY is pinned in `privacyBanner.test.ts`; this file pins
 *  that the shell PAINTS whatever the model hands it, which is why the defaults are obviously
 *  synthetic strings and not the shipped wording. */
function vmOf(overrides: Partial<PrivacyViewModel> = {}): PrivacyViewModel {
  return {
    statusLabel: 'SYNTHETIC STATUS',
    deleteLabel: 'SYNTHETIC DELETE',
    cancelLabel: 'SYNTHETIC CANCEL',
    exportLabel: 'SYNTHETIC EXPORT',
    deleteEnabled: true,
    cancelEnabled: true,
    exportEnabled: true,
    confirmPrompt: undefined,
    noticeKind: 'none',
    noticeLabel: undefined,
    // The three export fields. Defaults are the QUIET state (nothing to say, nothing to
    // download), so every pre-existing rb-52 case is unaffected and the rb-53 cases below opt in
    // through `overrides`.
    exportStatusLabel: undefined,
    downloadLabel: 'SYNTHETIC DOWNLOAD',
    downloadEnabled: false,
    // The leave-this-world fields default to a player who holds no world link.
    unbindShown: false,
    unbindLabel: 'SYNTHETIC UNBIND',
    unbindEnabled: false,
    unbindPrompt: undefined,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Handlers: six spies, so every "exactly one fired" assertion can also say "and the other
// five did not". A single "something was called" check misses delete -> cancel misrouting,
// which on this surface is the difference between starting and aborting an irreversible
// deletion.
// ---------------------------------------------------------------------------

// uif-16b: `fallbackRow` is an optional wiring hook, not a spied handler.
type HandlerName = Exclude<keyof PrivacyViewHandlers, 'fallbackRow'>;

const HANDLER_NAMES: readonly HandlerName[] = [
  'onDeleteRequested',
  'onDeleteConfirmed',
  'onConfirmCancelled',
  'onCancelDeletion',
  'onExportRequested',
  'onDismissed',
  // SEVEN now. Joining the roster (rather than being spied separately) is what makes
  // every pre-existing `expectOnly` assertion ALSO say "and the download handler did not fire" —
  // which is the misrouting this surface can least afford: `onExportRequested` asks the SERVER
  // to build a new export, `onExportDownload` saves the one already in the client.
  'onExportDownload',
  'onUnbindRequested',
  'onUnbindConfirmed',
];

let spies: Record<HandlerName, ReturnType<typeof vi.fn>>;
let view: PrivacyView;

function freshSpies(): Record<HandlerName, ReturnType<typeof vi.fn>> {
  return {
    onDeleteRequested: vi.fn(),
    onDeleteConfirmed: vi.fn(),
    onConfirmCancelled: vi.fn(),
    onCancelDeletion: vi.fn(),
    onExportRequested: vi.fn(),
    onDismissed: vi.fn(),
    onExportDownload: vi.fn(),
    onUnbindRequested: vi.fn(),
    onUnbindConfirmed: vi.fn(),
  };
}

function clearSpies(): void {
  for (const name of HANDLER_NAMES) spies[name].mockClear();
}

/** Exactly one handler fired, exactly once; the other five fired ZERO times. */
function expectOnly(fired: HandlerName): void {
  for (const name of HANDLER_NAMES) {
    expect(
      spies[name],
      name === fired
        ? `${name} must have fired exactly once`
        : `${name} must NOT have fired — a control wired to the wrong handler is how a Cancel ` +
            'button starts a deletion',
    ).toHaveBeenCalledTimes(name === fired ? 1 : 0);
  }
}

// ---------------------------------------------------------------------------
// The visibility walk — `main.ts`'s own `focusInsideHiddenSubtree` idiom, which that file
// documents as the ONE hiding discriminator in this repo ("inline `style.display = 'none'` is
// this repo's ONE hiding idiom — every overlay in both shell families hides that way").
// `checkVisibility()` is deliberately NOT used: this happy-dom version does not implement it,
// which would make the whole proof vacuous.
// ---------------------------------------------------------------------------

/** The nearest ancestor (INCLUDING the node itself) that is `display:none`, described for a
 *  failure message — or `null` when the node is on-screen all the way to `<body>`. */
function hiddenAncestorOf(start: Element | null): string | null {
  for (let node: Element | null = start; node instanceof HTMLElement; node = node.parentElement) {
    if (node.style.display === 'none') return node.id === '' ? node.tagName : `#${node.id}`;
  }
  return null;
}

function el(id: string): HTMLElement {
  const found = document.getElementById(id);
  expect(found, `#${id} must exist — the shell constructs it (A2-D2)`).not.toBeNull();
  return found as HTMLElement;
}

function btn(id: string): HTMLButtonElement {
  const node = el(id);
  expect(
    node.tagName,
    `#${id} must be a NATIVE <button>: a div-with-a-listener is unreachable by keyboard`,
  ).toBe('BUTTON');
  return node as HTMLButtonElement;
}

/**
 * The full reachability contract for one control, in the order that matters:
 * on-screen -> labelled -> correctly enabled -> and only then clickable.
 */
function expectReachableControl(id: string, label: string, enabled: boolean): HTMLButtonElement {
  const node = btn(id);
  expect(
    hiddenAncestorOf(node),
    `#${id} (or one of its ancestors) is display:none, so no human can reach it. A ` +
      '`.click()` still fires its handler in happy-dom and in Chromium, which is exactly why ' +
      'this assertion runs BEFORE the click ones',
  ).toBeNull();
  expect(
    (node.textContent ?? '').length,
    `#${id} must carry a non-empty label — a blank button has no accessible name and nothing ` +
      'for a sighted player to read either',
  ).toBeGreaterThan(0);
  expect(node.textContent, `#${id} must render the view model's own label`).toBe(label);
  expect(
    node.disabled,
    `#${id}.disabled must mirror the view model (expected disabled=${!enabled})`,
  ).toBe(!enabled);
  return node;
}

// ---------------------------------------------------------------------------

describe('PrivacyView (rb-52, PRV1-3/PRV1-4): the constructed DOM shell', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    spies = freshSpies();
    view = makePrivacyView(spies);
  });

  afterEach(() => {
    // Calling the PRODUCTION close is the sanctioned test-isolation device: `closeOverlayA11y`
    // with no record is a documented pure no-op (ui/overlayA11y.ts), and the module exports no
    // reset hook by design. Without this the deferred-focus timer and the focus trap from one
    // test leak into the next.
    sweepA11y();
    document.body.replaceChildren();
  });

  // -------------------------------------------------------------------------
  // Anti-vacuity for the whole file.
  // -------------------------------------------------------------------------

  it('RB52V-WALK-BITES: the display:none ancestor walk reports a REAL hidden ancestor before the overlay is opened, and none after', () => {
    // ★ THE ANTI-VACUITY TOOTH FOR EVERY OTHER TEST HERE. `hiddenAncestorOf` returning `null`
    // is the shape of "reachable"; a helper that had degenerated to always-null would make
    // every `expectReachableControl` call below pass regardless of what the shell ships. So it
    // is shown FAILING first, on a state where the answer is known: a freshly constructed,
    // never-shown overlay really is `display:none`, and the delete button really is inside it.
    // This is also the TRANSITION discipline in miniature — the hidden arm is asserted, then
    // the state is changed, then the visible arm is asserted. Neither is a static.
    expect(view.visible, 'a freshly constructed surface must start closed').toBe(false);
    expect(
      hiddenAncestorOf(el(DELETE_BTN_ID)),
      'before anything is painted, the delete button must be reported as hidden — if this is ' +
        'null the walk is broken and every reachability assertion in this file is vacuous',
    ).not.toBeNull();

    // ★ THE ANCESTOR HALF, ISOLATED. After `render()` but BEFORE `show()`, the button`s OWN
    // inline display has been cleared while the overlay root is still `display:none`. A walk
    // that only inspected the node itself (the third mutant `main.ts` records for this idiom)
    // would answer "reachable" here — which is precisely the state a claimView-shaped shell
    // ships in. The exact id below is what proves the walk CLIMBED.
    view.render(vmOf());
    expect(
      hiddenAncestorOf(el(DELETE_BTN_ID)),
      'with the button painted but the overlay still closed, the walk must climb to the ' +
        'overlay root — a self-only check would wrongly report this as reachable',
    ).toBe(`#${OVERLAY_ID}`);

    view.show();
    view.render(vmOf());
    expect(view.visible).toBe(true);
    expect(
      hiddenAncestorOf(el(DELETE_BTN_ID)),
      'after show() + render(), nothing on the path from the delete button to <body> may be ' +
        'display:none',
    ).toBeNull();
  });

  it('RB52V-SHELL-IDS: every id the contract names is constructed at runtime and lives inside the overlay root', () => {
    // WRONG IMPL KILLED (1): a shell that renames an id. `OVERLAY_A11Y.privacyView`'s
    // `initialFocusSelector` and `main.ts`'s Escape branch both resolve by id, so a rename is a
    // silently unfocusable, silently undismissable modal.
    // WRONG IMPL KILLED (2): a STATIC `index.html` shell (A2-D2).
    // The constructed route is proven here by the fact that the ids exist at all in a happy-dom
    // document that was emptied in `beforeEach` and never parsed any markup.
    for (const id of ALL_PRIVACY_IDS) {
      expect(document.getElementById(id), `#${id} must be constructed at runtime`).not.toBeNull();
    }
    expect(
      new Set(ALL_PRIVACY_IDS).size,
      'ANTI-VACUITY: the id roster must have no duplicates',
    ).toBe(ALL_PRIVACY_IDS.length);
    const overlay = el(OVERLAY_ID);
    for (const id of ALL_PRIVACY_IDS) {
      if (id === OVERLAY_ID) continue;
      expect(
        overlay.contains(el(id)),
        `#${id} must live INSIDE #${OVERLAY_ID} — a node parked on <body> is not hidden by ` +
          'the overlay`s close and would stay on screen forever',
      ).toBe(true);
    }
  });

  // uif-16b: RB52V-FOCUS-ANCHOR (the registry's `#privacy-close-btn` anchor resolves to a native
  // button inside this root) and RB52V-ANCHOR-NEVER-DISABLED (that anchor enabled in every phase)
  // pinned a close anchor that RETIRES with this view's own dialog. Replaced by the two tests
  // below (the anchor is gone; the section's anchor, defaultRow() ?? the frame's Close, is a shown
  // enabled control in every phase) and by ui/profileView.test.ts UIF16B.3's matrix over every
  // claim x privacy phase x section (the Close fallback included).
  it('UIF16B.2 the retired close anchor is gone: no #privacy-close-btn in the document, no button in the section that hides it, and the section opens no dialog of its own', () => {
    // WRONG IMPL KILLED: the old close anchor kept (two Close rows in one column, and a privacy
    // Close that hides the Privacy section ALONE inside an open Profile); a section that still
    // writes role/aria-modal/aria-label on show().
    view.show();
    view.render(vmOf({ confirmPrompt: 'SYNTHETIC CONFIRM PROMPT', downloadEnabled: true }));
    expect(document.getElementById(RETIRED_CLOSE_BTN_ID), 'the anchor retired').toBeNull();
    for (const b of Array.from(el(OVERLAY_ID).querySelectorAll('button'))) {
      b.click();
      expect(view.visible, `#${b.id}: no section button hides the section`).toBe(true);
    }
    for (const attr of ['role', 'aria-modal', 'aria-label']) {
      expect(el(OVERLAY_ID).hasAttribute(attr), `no ${attr} on the section`).toBe(false);
    }
    expect(el(OVERLAY_ID).classList.contains('mr-button-rows'), 'the column class').toBe(true);
  });

  it('UIF16B.3 in EVERY phase, incl. grace and terminal, the section`s anchor (defaultRow(), else the frame`s Close) is a shown, enabled control', () => {
    // WRONG IMPL KILLED: a default row that is a disabled Delete (grace/terminal: deletePermitted
    // is false outside `active`, so a focus on it is a dead control and the trap has nothing to
    // hand on); a default row on a hidden confirm button; a defaultRow() that is never undefined
    // when every row is refused (then the frame's Close cannot take over). happy-dom focuses a
    // disabled node, so the oracle is the control's own `disabled` and display, never focus.
    view.show();
    let checked = 0;
    const phasesSeen = new Set<string>();
    for (const [label, state] of RB52_MATRIX) {
      view.render(buildPrivacyViewModel(state));
      const anchor = (view.defaultRow() ?? fallbackStandin()) as HTMLButtonElement;
      expect(anchor.disabled, `${label}: the anchor must never be disabled`).toBe(false);
      expect(hiddenAncestorOf(anchor), `${label}: the anchor must be on screen`).toBeNull();
      if (view.sectionRows().length === 0) {
        expect(view.defaultRow(), `${label}: no rows, so no default (Close takes it)`).toBe(
          undefined,
        );
      } else {
        expect(view.sectionRows(), `${label}: the default is a row`).toContain(anchor);
      }
      phasesSeen.add(state.countdown.phase);
      checked += 1;
    }
    expect(checked, 'ANTI-VACUITY: every matrix state must have been rendered').toBe(
      RB52_MATRIX.length,
    );
    // The two phases that make this tooth necessary must BOTH be in the matrix, or it is a
    // parameterised assertion over states in which the delete button happens to be enabled.
    expect(phasesSeen.has('grace'), 'ANTI-VACUITY: the matrix must reach grace').toBe(true);
    expect(phasesSeen.has('terminal'), 'ANTI-VACUITY: the matrix must reach terminal').toBe(true);
  });

  // -------------------------------------------------------------------------
  // TOOTH 1 + TOOTH 2 — reachable controls, exclusively wired.
  // -------------------------------------------------------------------------

  const CONTROLS: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly handler: HandlerName;
  }> = [
    { id: DELETE_BTN_ID, label: 'SYNTHETIC DELETE', handler: 'onDeleteRequested' },
    { id: CANCEL_BTN_ID, label: 'SYNTHETIC CANCEL', handler: 'onCancelDeletion' },
    { id: EXPORT_BTN_ID, label: 'SYNTHETIC EXPORT', handler: 'onExportRequested' },
  ];

  it.each(
    CONTROLS,
  )('RB52V-CONTROL-REACHABLE ($id is visible, labelled, enabled — and fires $handler and NOTHING else)', ({
    id,
    label,
    handler,
  }) => {
    // WRONG IMPL KILLED (1) ★ THE MEASURED ONE: copying `claimView.ts`'s `#wireButton`
    // verbatim. `ensureElement` creates every node `display:none` and claimView never
    // un-hides its buttons, so that shell ships five blank invisible controls whose handlers
    // a `.click()` still fires. Every click-only test passes; the human sees an empty box.
    // The walk + the label assertion inside `expectReachableControl` are what see it.
    // WRONG IMPL KILLED (2): a control wired to the wrong handler (delete -> cancel). The
    // five zero-count assertions in `expectOnly` are what see THAT; a bare "some handler
    // fired" check cannot.
    // WRONG IMPL KILLED (3): a handler bound at construction to a stale closure so a second
    // click fires nothing — the call count is exact, not `toHaveBeenCalled`.
    view.show();
    view.render(vmOf());
    clearSpies();
    const node = expectReachableControl(id, label, true);
    node.click();
    expectOnly(handler);
  });

  it('RB52V-DISABLED-MIRROR: `disabled` follows the view model in BOTH directions, per control', () => {
    // WRONG IMPL KILLED (1) ★: never writing `disabled` at all. Every control would stay live,
    // so a `terminal` account still offers Cancel and a `PendingDeletion` one still offers
    // Delete — a button that silently does nothing, on the one surface where "nothing happened"
    // and "your account is being erased" are the two possible readings.
    // WRONG IMPL KILLED (2): writing `disabled` ONCE and never clearing it on the way back —
    // hence the TRANSITION below (enabled -> disabled -> enabled), never a static snapshot.
    // WRONG IMPL KILLED (3): a transposition (delete reading cancelEnabled): the middle render
    // gives the three flags three DIFFERENT values, so a swap cannot survive it.
    view.show();
    view.render(vmOf());
    expect(btn(DELETE_BTN_ID).disabled).toBe(false);
    expect(btn(CANCEL_BTN_ID).disabled).toBe(false);
    expect(btn(EXPORT_BTN_ID).disabled).toBe(false);

    view.render(vmOf({ deleteEnabled: false, cancelEnabled: true, exportEnabled: false }));
    expect(btn(DELETE_BTN_ID).disabled, 'delete must follow deleteEnabled').toBe(true);
    expect(btn(CANCEL_BTN_ID).disabled, 'cancel must follow cancelEnabled').toBe(false);
    expect(btn(EXPORT_BTN_ID).disabled, 'export must follow exportEnabled').toBe(true);

    view.render(vmOf({ deleteEnabled: true, cancelEnabled: false, exportEnabled: true }));
    expect(btn(DELETE_BTN_ID).disabled).toBe(false);
    expect(btn(CANCEL_BTN_ID).disabled).toBe(true);
    expect(btn(EXPORT_BTN_ID).disabled).toBe(false);
  });

  it('RB52V-CONFIRM-STEP-TWO: the confirm row appears only while armed, is reachable while it is, and its two buttons are exclusively wired', () => {
    // WRONG IMPL KILLED (1) ★: painting step two unconditionally. A bare "Confirm deletion"
    // sitting beside "Delete my account" at all times turns the two-step gate for an
    // irreversible action into a one-click delete.
    // WRONG IMPL KILLED (2): a confirm row that is present but display:none while armed —
    // clickable in a test, invisible to the player, so the two-step flow dead-ends after step
    // one. The `hiddenAncestorOf` walks inlined below are what see it.
    // WRONG IMPL KILLED (3): both confirm buttons wired to the same handler (so "Keep my
    // account" confirms the deletion). Two separate exclusive assertions are what see it.
    // ORDER IS THE TRANSITION DISCIPLINE: the armed (positive) state is asserted FIRST, then
    // the render that must remove it — a born-hidden row makes the disarmed assertion vacuous.
    view.show();
    view.render(vmOf({ confirmPrompt: 'SYNTHETIC CONFIRM PROMPT' }));
    expect(el(CONFIRM_ID).textContent).toBe('SYNTHETIC CONFIRM PROMPT');
    expect(
      hiddenAncestorOf(el(CONFIRM_ID)),
      'the armed prompt must be ON SCREEN, not merely present in the DOM',
    ).toBeNull();

    clearSpies();
    const confirmNode = btn(CONFIRM_BTN_ID);
    expect(hiddenAncestorOf(confirmNode), 'step two must be reachable while armed').toBeNull();
    expect((confirmNode.textContent ?? '').length).toBeGreaterThan(0);
    expect(confirmNode.disabled, 'step two must be enabled while armed').toBe(false);
    confirmNode.click();
    expectOnly('onDeleteConfirmed');

    view.render(vmOf({ confirmPrompt: 'SYNTHETIC CONFIRM PROMPT' }));
    clearSpies();
    const keepNode = btn(CONFIRM_CANCEL_BTN_ID);
    expect(hiddenAncestorOf(keepNode)).toBeNull();
    expect((keepNode.textContent ?? '').length).toBeGreaterThan(0);
    expect(
      keepNode.textContent,
      'the two confirm-row buttons must not share one label — a player must be able to tell ' +
        'the irreversible one from the escape hatch',
    ).not.toBe(confirmNode.textContent);
    keepNode.click();
    expectOnly('onConfirmCancelled');

    // TRANSITION AWAY: disarming must take the whole row off screen again.
    view.render(vmOf({ confirmPrompt: undefined }));
    expect(el(CONFIRM_ID).textContent, 'the disarmed prompt must be blank').toBe('');
    expect(
      hiddenAncestorOf(el(CONFIRM_ID)),
      'the disarmed prompt must be HIDDEN, not just emptied — a blank paragraph still occupies ' +
        'the layout and still reads as a control the player half-completed',
    ).not.toBeNull();
    expect(
      hiddenAncestorOf(btn(CONFIRM_BTN_ID)),
      'step two must be off screen once the confirmation is disarmed',
    ).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // TOOTH 3 — the distinct terminal notice, from the ROW, with no click.
  // -------------------------------------------------------------------------

  it('RB52V-TERMINAL-ROW-NO-CLICK: opening on an already-erased account renders the exact PRIVACY_TERMINAL_NOTICE with ZERO interaction', () => {
    // ★ THE CRITERION, AT THE DOM TIER. "render the distinct terminal notice once
    // terminal_at_ms is Some" — on OPEN, with no click anywhere.
    // WRONG IMPL KILLED (1) ★ THE MEASURED DEFECT: a view model keyed on
    // `state.notice` alone. `account-changed` never writes `notice`, so the notice element
    // would be EMPTY here and the criterion fails while every click-driven test passes. The
    // fixture is built by RUNNING `privacyStep` with a real `deriveDeletionCountdown`, never by
    // hand-setting `notice`, precisely so that route is the one under test.
    // WRONG IMPL KILLED (2): a truthiness-keyed terminal test upstream — `terminalAtMs` is `0n`
    // here, a valid marker, and `if (terminalAtMs)` inverts PRV1-4 on exactly this value.
    // WRONG IMPL KILLED (3): a notice element that carries the right text but is display:none
    // (or sits inside a hidden row) — invisible to the player, green to a textContent check.
    expect(
      TERMINAL_ROW_STATE.countdown.phase,
      'ANTI-VACUITY: the fixture must really be the terminal phase',
    ).toBe('terminal');
    expect(
      TERMINAL_ROW_STATE.notice,
      'ANTI-VACUITY + THE POINT: no notice CODE was written, so only the ROW can drive this',
    ).toBe('none');

    view.show();
    view.render(buildPrivacyViewModel(TERMINAL_ROW_STATE));
    for (const name of HANDLER_NAMES) {
      expect(
        spies[name],
        `${name} must not have fired — nothing was clicked`,
      ).toHaveBeenCalledTimes(0);
    }
    const notice = el(NOTICE_ID);
    expect(notice.textContent).toBe(PRIVACY_TERMINAL_NOTICE);
    expect(
      hiddenAncestorOf(notice),
      'the terminal notice must be ON SCREEN — this is the only place the player is told the ' +
        'account is already gone',
    ).toBeNull();

    // TRANSITION AWAY: a cancelled/never-started deletion must clear it again. Without this
    // arm, a frozen notice would sit on the surface for the rest of the page's life.
    view.render(
      buildPrivacyViewModel(rb52State([{ kind: 'account-changed', countdown: RB52_ACTIVE }])),
    );
    expect(el(NOTICE_ID).textContent, 'the notice must be cleared, not frozen').toBe('');
    expect(
      hiddenAncestorOf(el(NOTICE_ID)),
      'and hidden — an empty but displayed notice box is a paint bug the player reads as a ' +
        'half-loaded surface',
    ).not.toBeNull();
  });

  it('RB52V-TERMINAL-BOTH-ROUTES: the rejected-cancel route renders the SAME string, and a plain rejection renders a DIFFERENT one', () => {
    // WRONG IMPL KILLED (1): keying the terminal copy on `countdown.phase` alone. The row can
    // still read `grace` when the client's subscription has not caught up with the server's
    // erasure, and this rejection is then the only signal the player gets.
    // WRONG IMPL KILLED (2) ★: collapsing `request-rejected` onto the terminal sentence, so a
    // rate-limited export tells the player their account is permanently deleted.
    expect(
      RB52_TERMINAL_REJECT_MESSAGE.endsWith(SERVER_ALREADY_DELETED_MESSAGE),
      'ANTI-DRIFT: the fixture must still be the composed shape the shell really delivers',
    ).toBe(true);
    expect(
      REJECTED_CANCEL_STATE.notice,
      'ANTI-VACUITY: the model must have classified this as the terminal outcome',
    ).toBe('permanently-deleted');

    view.show();
    view.render(buildPrivacyViewModel(REJECTED_CANCEL_STATE));
    expect(el(NOTICE_ID).textContent).toBe(PRIVACY_TERMINAL_NOTICE);
    expect(hiddenAncestorOf(el(NOTICE_ID))).toBeNull();

    view.render(
      buildPrivacyViewModel(
        rb52State([
          { kind: 'account-changed', countdown: RB52_GRACE },
          { kind: 'export-requested', hasLiveConnection: true },
          { kind: 'request-failed', which: 'export', message: RB52_PLAIN_REJECT_MESSAGE },
        ]),
      ),
    );
    expect(el(NOTICE_ID).textContent, 'the server message is rendered VERBATIM').toBe(
      RB52_PLAIN_REJECT_MESSAGE,
    );
    expect(
      el(NOTICE_ID).textContent,
      'and it must NOT be the terminal sentence — this account still has a live, cancellable ' +
        'grace window',
    ).not.toBe(PRIVACY_TERMINAL_NOTICE);
  });

  // -------------------------------------------------------------------------
  // TOOTH 7 — the section 9 disclosure is on screen in EVERY state.
  // -------------------------------------------------------------------------

  it.each(
    RB52_MATRIX.map(([where, state]) => ({ where, state })),
  )('RB52V-DISCLOSURE-ALWAYS ($where still shows the full section 9 pseudonymization sentence)', ({
    state,
  }) => {
    // WRONG IMPL KILLED ★: a render path that blanks or replaces the disclosure on ONE branch
    // — the terminal one being the obvious candidate ("the account is gone, the caveat no
    // longer applies"). It is exactly backwards: the sentence explains that the Identity key
    // and its behavioral history are NOT purged, which is most load-bearing precisely when
    // the account has just been erased. A single-state assertion cannot see a one-branch
    // blank; the matrix can.
    // WRONG IMPL KILLED (2): a disclosure written once at construction and then destroyed by
    // a later `replaceChildren()`-style rebuild — the assertion runs AFTER a render.
    view.show();
    view.render(buildPrivacyViewModel(state));
    const disclosure = el(DISCLOSURE_ID);
    expect(disclosure.textContent).toBe(PRIVACY_PSEUDONYMIZATION_DISCLOSURE);
    expect(
      hiddenAncestorOf(disclosure),
      'the disclosure must be ON SCREEN in this state, not merely present in the DOM',
    ).toBeNull();
  });

  it('RB52V-ERASURE-CENSUS-DOM: "erasure" appears exactly once in the rendered surface, and only inside the disclosure element', () => {
    // ⚠ A "the surface must not contain the word erasure" scan is the WRONG gate and would fail
    // CORRECT code: the mandated sentence ENDS in "not erasure." The invariant is a census.
    // WRONG IMPL KILLED ★: a terminal notice, status line or confirm prompt that promises
    // "permanent erasure of your data" — legally false on this server, which anonymizes the
    // Identity key rather than erasing it. It is invisible to any assertion scoped to the
    // disclosure alone, because the disclosure would still be correct.
    view.show();
    view.render(buildPrivacyViewModel(TERMINAL_ROW_STATE));

    let count = 0;
    let from = 0;
    const disclosureText = el(DISCLOSURE_ID).textContent ?? '';
    for (;;) {
      const at = disclosureText.indexOf('erasure', from);
      if (at === -1) break;
      count += 1;
      from = at + 'erasure'.length;
    }
    expect(count, 'the disclosure carries the word exactly once, as its final word').toBe(1);

    for (const id of ALL_PRIVACY_IDS) {
      if (id === DISCLOSURE_ID || id === OVERLAY_ID) continue;
      const text = el(id).textContent ?? '';
      expect(
        text.indexOf('erasure'),
        `#${id} renders ${JSON.stringify(text)}, which uses the word "erasure". Only the ` +
          'section 9 disclosure may — every other sentence promising erasure is a legally ' +
          'significant false claim about what this server actually does',
      ).toBe(-1);
    }
  });

  // -------------------------------------------------------------------------
  // TOOTH 8 — the status line is FORMATTED from the injected window.
  // -------------------------------------------------------------------------

  it('RB52V-STATUS-TICKS: two different injected remaining times paint two different status lines', () => {
    // WRONG IMPL KILLED (1) ★: an AUTHORED duration anywhere on the path ("in 7 days"). No
    // numeric-duplicate guard sees a PROSE duration, and it desyncs the moment an operator
    // retunes the real constant. Two different injected windows producing two different painted
    // sentences is the positive tooth that closes it, and it is asserted on the DOM rather than
    // on the model so a shell that paints a hard-coded string of its own is caught too.
    // WRONG IMPL KILLED (2): a status element written once at construction and never
    // re-rendered — the second render below would leave the first sentence on screen.
    view.show();
    view.render(
      buildPrivacyViewModel(rb52State([{ kind: 'account-changed', countdown: RB52_GRACE }])),
    );
    const first = el(STATUS_ID).textContent ?? '';
    expect(first.length, 'the status line must be painted and non-empty').toBeGreaterThan(0);
    expect(hiddenAncestorOf(el(STATUS_ID)), 'and on screen').toBeNull();

    view.render(
      buildPrivacyViewModel(rb52State([{ kind: 'account-changed', countdown: RB52_GRACE_LATER }])),
    );
    const second = el(STATUS_ID).textContent ?? '';
    expect(
      second,
      `both remaining times painted ${JSON.stringify(first)} — the duration was AUTHORED, not ` +
        'formatted from the injected window',
    ).not.toBe(first);
  });

  // -------------------------------------------------------------------------
  // TOOTH 4 — every close disarms.
  // -------------------------------------------------------------------------

  it('RB52V-DISARM-ON-CLOSE: hide() calls onDismissed, and a re-open shows no confirmation prompt', () => {
    // ★ WHY THE DISARM LIVES IN `hide()` AND NOT AT THE CALL SITE:
    // `privacyView` is in `BATTLE_FORCE_HIDE`, and a battle auto-show reaches this shell
    // through `main.ts`'s handle table, whose entry is the byte-identical
    // `privacyView?.hide()` — it cannot carry the disarm itself.
    // So a force-hide with an armed delete confirmation would leave the model armed behind a
    // hidden overlay, and the player's NEXT click on a re-opened surface would be step two of a
    // confirmation they no longer remember giving.
    // WRONG IMPL KILLED (1) ★: `hide()` that only writes display + closeOverlayA11y (the
    // claimView shape). `onDismissed` never fires and the model stays armed.
    // WRONG IMPL KILLED (2): a disarm wired to Escape only, in `main.ts`, leaving the
    // force-hide path armed. The handler is asserted here, on the shell's own `hide()`.
    // The model is driven for real below — the spy runs the SAME `confirm-cancelled` event
    // `main.ts`'s `onDismissed` dispatches — so this proves the round trip, not just the call.
    let state = rb52State([
      { kind: 'account-changed', countdown: RB52_ACTIVE },
      { kind: 'delete-requested' },
    ]);
    expect(state.confirm, 'ANTI-VACUITY: step one must really have armed the model').toBe(
      'delete-armed',
    );
    spies.onDismissed.mockImplementation(() => {
      state = privacyStep(state, { kind: 'confirm-cancelled' }).next;
    });

    view.show();
    view.render(buildPrivacyViewModel(state));
    expect(
      (el(CONFIRM_ID).textContent ?? '').length,
      'POSITIVE FIRST: the armed prompt must really be on screen before the close',
    ).toBeGreaterThan(0);
    expect(hiddenAncestorOf(el(CONFIRM_ID))).toBeNull();

    clearSpies();
    view.hide();
    expect(spies.onDismissed, 'hide() must notify the model exactly once').toHaveBeenCalledTimes(1);
    for (const name of HANDLER_NAMES) {
      if (name === 'onDismissed') continue;
      expect(spies[name], `${name} must not fire on a close`).toHaveBeenCalledTimes(0);
    }
    expect(view.visible, 'and the surface must actually be closed').toBe(false);
    expect(state.confirm, 'the close must have DISARMED the confirmation').toBe('none');

    // RE-OPEN: the surface must come back with no half-completed irreversible action on it.
    view.show();
    view.render(buildPrivacyViewModel(state));
    expect(el(CONFIRM_ID).textContent, 'a re-opened surface shows no prompt').toBe('');
    expect(
      hiddenAncestorOf(el(CONFIRM_ID)),
      'and the confirm row is off screen again',
    ).not.toBeNull();
    expect(
      hiddenAncestorOf(btn(CONFIRM_BTN_ID)),
      'step two must not be reachable on a re-opened, disarmed surface',
    ).not.toBeNull();
  });

  it('RB52V-VISIBILITY-LIFECYCLE: `visible` tracks show/hide/toggle, and toggle-close also disarms', () => {
    // WRONG IMPL KILLED (1): a `visible` getter reading a shadow field rather than the DOM —
    // `main.ts` probes this getter for `canOpen`, `anyOverlayVisible` and the Escape branch, so
    // a getter that disagrees with the paint makes the modal simultaneously open and closed.
    // WRONG IMPL KILLED (2): `toggle()` that only ever shows (or that bypasses `hide()` and so
    // skips the disarm) — the toggle path is a real close path and must carry the same
    // guarantee. The call count below is what sees it.
    expect(view.visible).toBe(false);
    view.show();
    expect(view.visible).toBe(true);
    clearSpies();
    view.toggle();
    expect(view.visible, 'toggle on an open surface must close it').toBe(false);
    expect(spies.onDismissed, 'and the toggle-close must disarm too').toHaveBeenCalledTimes(1);
    view.toggle();
    expect(view.visible, 'toggle on a closed surface must open it').toBe(true);
  });

  // -------------------------------------------------------------------------
  // rb-53 — the DOWNLOAD control and the
  // export status line. Appended INSIDE this describe so they share the same
  // beforeEach/afterEach lifecycle (one constructed shell, one cleanup path).
  //
  // THE CONTRACT THIS TIER ADDS:
  //   * `<button id="privacy-download-btn">`, declared `HTMLButtonElement`, ALWAYS PAINTED and
  //     only ever `disabled` (A3-D4) — never `display:none`;
  //   * `<p id="privacy-export-status">`, hidden when `vm.exportStatusLabel === undefined`,
  //     mirroring `#privacy-notice`;
  //   * `PrivacyViewHandlers` gains `readonly onExportDownload: () => void;`.
  // Every decision stays in `ui/privacyBanner.ts`; this file only paints.
  // -------------------------------------------------------------------------

  /** The four `ExportAssemblyStatus` outcomes as this tier sees them: a label and an enablement.
   *  The COPY is pinned in privacyBanner.test.ts — these are obviously synthetic strings, so a
   *  shell that painted a hard-coded sentence of its own would fail here. */
  const RB53_EXPORT_STATES: ReadonlyArray<{
    readonly where: string;
    readonly label: string;
    readonly enabled: boolean;
  }> = [
    { where: 'none: nothing has arrived', label: 'SYNTHETIC EXPORT NONE', enabled: false },
    { where: 'incomplete: still streaming', label: 'SYNTHETIC EXPORT INCOMPLETE', enabled: false },
    {
      where: 'inconsistent: the delivered rows disagree',
      label: 'SYNTHETIC EXPORT INCONSISTENT',
      enabled: false,
    },
    { where: 'complete: the artifact is ready', label: 'SYNTHETIC EXPORT COMPLETE', enabled: true },
  ];

  /** The ids of every ancestor of `node`, nearest first — used to prove a node is REACHABLE
   *  from the overlay root by WALKING, never by clicking it (this file's standing rule). */
  function ancestorMarkersOf(node: Element | null): string[] {
    const out: string[] = [];
    for (
      let el: Element | null = node?.parentElement ?? null;
      el instanceof HTMLElement;
      el = el.parentElement
    ) {
      out.push(el.id === '' ? el.tagName : `#${el.id}`);
    }
    return out;
  }

  it('★★ RB53V-DOWNLOAD-ALWAYS-PAINTED: the download control is a labelled native <button> that is NEVER display:none — in all four export states', () => {
    // ★ THIS IS A3-D4, AND IT IS LOAD-BEARING RATHER THAN COSMETIC. Unlike every other control
    // in this file, the download control's enablement is driven by INCOMING SERVER DATA, so it
    // can flip WHILE THE PLAYER HAS IT FOCUSED. `overlayRegistry.ts:275-279` records the
    // consequence of a focused node disappearing: focus falls to <body>, which is NOT a
    // descendant of the overlay root, so `focusTrap`'s capture listener never fires and Tab
    // walks the page behind an `aria-modal` dialog Chromium does not make AT-inert. A control
    // that vanishes under focus is that defect through a new door.
    // WRONG IMPL KILLED (1) ★ THE MEASURED SHAPE: hide-when-disabled —
    //   `this.#downloadBtn.style.display = vm.downloadEnabled ? '' : 'none';`, i.e. exactly what
    //   the confirm row two methods above legitimately does. The THREE non-complete states are
    //   asserted explicitly because they are the states the export spends almost all of its
    //   life in, and a `complete`-only assertion would never see it.
    // WRONG IMPL KILLED (2): the claimView `#wireButton` shape — `ensureElement` creates every
    //   node `display:none` and never un-hides it, so the control ships BLANK and INVISIBLE
    //   while a programmatic `.click()` still fires its handler. The walk + the label assertion
    //   are what see it; a click-only test certifies an invisible surface as reachable.
    // WRONG IMPL KILLED (3): a `<div>` with a listener
    //   a div is unreachable by keyboard.
    view.show();
    let checked = 0;
    for (const state of RB53_EXPORT_STATES) {
      view.render(vmOf({ exportStatusLabel: state.label, downloadEnabled: state.enabled }));
      const node = btn(DOWNLOAD_BTN_ID);
      expect(
        hiddenAncestorOf(node),
        `${state.where}: #${DOWNLOAD_BTN_ID} (or an ancestor) is display:none, so no human can ` +
          'reach it — and if it vanished while focused, focus falls to <body> and every ' +
          'keyboard user is outside the modal with the trap silently inert (A3-D4)',
      ).toBeNull();
      expect(
        node.style.display,
        `${state.where}: the download control must never carry an inline display:none of its own`,
      ).not.toBe('none');
      expect(
        (node.textContent ?? '').length,
        `${state.where}: the download control must carry a non-empty label — a blank button has ` +
          'no accessible name and nothing for a sighted player to read either',
      ).toBeGreaterThan(0);
      expect(node.textContent, `${state.where}: it must render the view model's own label`).toBe(
        'SYNTHETIC DOWNLOAD',
      );
      checked += 1;
    }
    expect(checked, 'ANTI-VACUITY: all four export states must have been rendered').toBe(
      RB53_EXPORT_STATES.length,
    );
  });

  it('★★ RB53V-DOWNLOAD-DISABLED-MIRROR: `disabled` is false EXACTLY when downloadEnabled, in BOTH directions', () => {
    // WRONG IMPL KILLED (1) ★: never writing `disabled` at all — the control would be live on an
    //   `incomplete` assembly, and clicking it hands the player a TRUNCATED personal-data file
    //   (or an empty one: the core returns `artifact: undefined` for every non-complete status)
    //   while calling it their export. That is worse than refusing, because it looks
    //   authoritative.
    // WRONG IMPL KILLED (2): writing `disabled` ONCE and never clearing it on the way back —
    //   hence the TRANSITION below (disabled -> enabled -> disabled), never a static snapshot.
    //   This direction is the one the arrival edge depends on: chunks stream in and the control
    //   must come alive without a re-open.
    // WRONG IMPL KILLED (3): reading the WRONG flag (`vm.exportEnabled`, its nearest neighbour)
    //   — the middle render gives the two flags DIFFERENT values, so the transposition cannot
    //   survive it.
    view.show();
    view.render(vmOf({ downloadEnabled: false, exportEnabled: true }));
    expect(
      btn(DOWNLOAD_BTN_ID).disabled,
      'nothing to download yet — the control is painted and refused',
    ).toBe(true);

    view.render(vmOf({ downloadEnabled: true, exportEnabled: false }));
    expect(
      btn(DOWNLOAD_BTN_ID).disabled,
      'the artifact arrived: the control must come ALIVE without a re-open. (exportEnabled is ' +
        'false here on purpose — a shell reading that flag instead would still be disabled)',
    ).toBe(false);

    view.render(vmOf({ downloadEnabled: false, exportEnabled: true }));
    expect(
      btn(DOWNLOAD_BTN_ID).disabled,
      'and it must go BACK to refused when the export is reaped server-side — a one-way write ' +
        'leaves a live button over a file that no longer exists',
    ).toBe(true);
  });

  it('★★ RB53V-DOWNLOAD-CLICK-EXCLUSIVE: clicking the enabled control fires onExportDownload exactly once and NOTHING else', () => {
    // WRONG IMPL KILLED (1) ★ THE MISROUTING THAT MATTERS ON THIS SURFACE: the download control
    //   wired to `onExportRequested` (a copy-paste of the export branch one line above). The
    //   player presses "Download" and the client asks the SERVER to build ANOTHER export — which
    //   purges the live rows and re-mints them, so the artifact they were about to save
    //   disappears. The six zero-count assertions in `expectOnly` are what see it; a bare
    //   "something fired" check cannot.
    // WRONG IMPL KILLED (2): a handler bound at construction to a stale closure so a second
    //   click fires nothing — the call count is exact, not `toHaveBeenCalled`.
    // REACHABILITY FIRST, as everywhere in this file: on screen and labelled BEFORE the click.
    view.show();
    view.render(vmOf({ downloadEnabled: true, exportStatusLabel: 'SYNTHETIC EXPORT COMPLETE' }));
    clearSpies();
    const node = expectReachableControl(DOWNLOAD_BTN_ID, 'SYNTHETIC DOWNLOAD', true);
    node.click();
    expectOnly('onExportDownload');
  });

  it('★★ RB53V-EXPORT-STATUS-BOTH-WAYS: the status line shows the label and HIDES on undefined — asserted in BOTH directions', () => {
    // WRONG IMPL KILLED (1) ★: a node written ONCE and then frozen — the transition is asserted
    //   twice, hidden -> visible -> hidden, so a shell that paints the first label and never
    //   updates fails the second render, and one that never hides fails the third.
    // WRONG IMPL KILLED (2): keying the hide on `''` instead of `undefined` (or on
    //   `?? ''`) — the view model deliberately distinguishes "nothing to say" (undefined) from
    //   any sentence, and an empty-but-displayed paragraph occupies the layout forever, which
    //   the player reads as a half-loaded surface.
    // WRONG IMPL KILLED (3): rendering the export status into `#privacy-notice` or
    //   `#privacy-status` instead of its own node — the two neighbours are asserted UNMOVED, so
    //   a shell that reused either would fail here rather than silently overwriting the
    //   deletion deadline or the server's rejection message with an export sentence.
    view.show();

    // HIDDEN FIRST — the state the surface opens in before any batch has been applied.
    view.render(vmOf({ exportStatusLabel: undefined }));
    expect(el(EXPORT_STATUS_ID).textContent, 'nothing to say ⇒ nothing rendered').toBe('');
    expect(
      hiddenAncestorOf(el(EXPORT_STATUS_ID)),
      'and the paragraph must be OFF SCREEN, not merely emptied',
    ).not.toBeNull();

    // VISIBLE — a real sentence arrives.
    const beforeStatus = el(STATUS_ID).textContent;
    const beforeNotice = el(NOTICE_ID).textContent;
    view.render(vmOf({ exportStatusLabel: 'SYNTHETIC EXPORT INCOMPLETE' }));
    expect(el(EXPORT_STATUS_ID).textContent).toBe('SYNTHETIC EXPORT INCOMPLETE');
    expect(
      hiddenAncestorOf(el(EXPORT_STATUS_ID)),
      'the export sentence must be ON SCREEN — it is the only place the player is told whether ' +
        'their export is streaming, broken or ready',
    ).toBeNull();
    expect(
      el(STATUS_ID).textContent,
      'the DELETION status line must be untouched — it carries a legal deadline, and an export ' +
        'sentence written over it is that deadline silently replaced',
    ).toBe(beforeStatus);
    expect(el(NOTICE_ID).textContent, 'and the notice line must be untouched too').toBe(
      beforeNotice,
    );

    // HIDDEN AGAIN — the assembly is cleared (a reconnect, or a reaped export).
    view.render(vmOf({ exportStatusLabel: undefined }));
    expect(el(EXPORT_STATUS_ID).textContent, 'the sentence must be cleared, not frozen').toBe('');
    expect(
      hiddenAncestorOf(el(EXPORT_STATUS_ID)),
      'and hidden again — without this arm a stale "your export is ready" sits on the surface ' +
        'for the rest of the page`s life, over an artifact the client no longer holds',
    ).not.toBeNull();
  });

  it('★ RB53V-NEW-NODES-INSIDE-OVERLAY: both new ids are DESCENDANTS of #privacy-overlay, proved by walking the ancestor chain', () => {
    // WRONG IMPL KILLED: a node created by `ensureElement` and never appended to the overlay
    //   root — it stays parked on <body>, where `hide()` cannot reach it. The download control
    //   would then remain on screen, over the world, after the modal closes; and because it is
    //   outside the root, `focusTrap` would never see it either.
    // Proved by WALKING, never by clicking: a `.click()` fires the handler of a node parked
    // anywhere in the document, so it says nothing at all about where the node lives.
    view.show();
    view.render(vmOf({ exportStatusLabel: 'SYNTHETIC EXPORT COMPLETE', downloadEnabled: true }));
    for (const id of [DOWNLOAD_BTN_ID, EXPORT_STATUS_ID]) {
      const markers = ancestorMarkersOf(el(id));
      expect(
        markers.indexOf(`#${OVERLAY_ID}`),
        `#${id} must have #${OVERLAY_ID} among its ancestors; walked ${JSON.stringify(markers)}. ` +
          'A node parked on <body> is not hidden by the overlay`s close and would stay on ' +
          'screen forever',
      ).not.toBe(-1);
      expect(
        hiddenAncestorOf(el(id)),
        `#${id} must be reachable once the surface is open`,
      ).toBeNull();
    }
    expect(
      el(EXPORT_STATUS_ID).tagName,
      'the export status line is a paragraph, not a button',
    ).toBe('P');
  });
});

// ===========================================================================================
// ctl-8h (CTL8H.4): the privacy frame's rows, its default-No and B3.
//
// The rows are the overlay's real shown AND enabled buttons in DOM order (close, delete, [confirm,
// keep while armed], cancel, export, download); the cursor IS document.activeElement. privacyScreen
// hands the view one-shot row tokens through `walk(view,op)` (see renameView.test.ts for the
// contract's wording). Re-seating on a render happens ONLY when the overlay was already visible
// before it: the arm edge focuses Keep (#privacy-confirm-cancel-btn), never Confirm; the disarm
// edge focuses the arming button (#privacy-delete-btn); a focused control that the render hid or
// DISABLED goes to the default row (the first row, or Keep when armed). A plain re-render with the
// same vm never moves focus.
//
// INTENTIONAL CHANGE (ctl-8h): privacyView.ts's header said "NO .focus() ANYWHERE IN THIS FILE";
// the view now moves focus in applyRowOp and on the arm / disarm / hidden-control re-seat. Nothing in
// this file pinned that sentence.
//
// INTENTIONAL CHANGE (uif-16b): the close anchor retires, so every row list below loses its first
// entry (`privacy-close-btn`) and the unarmed default row is the first ACTION (Delete when
// enabled); a focused control that a render disables while unarmed now goes to `fallbackRow()`
// (the frame's Close, stood in for here), never the first row; the walk is the `walk` helper
// (applyRowOp retires) and its identity-memo segment moved to ui/profileView.test.ts UIF16B.2.
// ===========================================================================================

describe('PrivacyView ctl-8h: rows, default-No and B3', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    spies = freshSpies();
    view = makePrivacyView(spies);
  });

  afterEach(() => {
    sweepA11y();
    document.body.replaceChildren();
  });

  const move = (delta: -1 | 1): RowOp => ({ kind: 'move', delta });
  const activate = (): RowOp => ({ kind: 'activate' });
  const focusedId = (): string => (document.activeElement as HTMLElement | null)?.id ?? '';
  const blurAll = (): void => (document.activeElement as HTMLElement | null)?.blur();
  const ARMED = 'SYNTHETIC CONFIRM PROMPT';
  const fired = (): HandlerName[] =>
    HANDLER_NAMES.filter((name) => spies[name].mock.calls.length > 0);

  /** The ids of the focusable rows, found by pressing the view's own D-pad: seat the default row,
   *  walk to the first row (clamped), then walk down until the cursor stops. */
  function walkRows(): string[] {
    blurAll();
    walk(view, move(-1));
    for (let i = 0; i < 12; i += 1) walk(view, move(-1));
    const out = [focusedId()];
    for (let i = 0; i < 12; i += 1) {
      walk(view, move(1));
      const id = focusedId();
      if (id === out[out.length - 1]) break;
      out.push(id);
    }
    return out;
  }

  it('CTL8H-4-VIEW-ROW-OPS: the section walk covers the shown AND enabled buttons in DOM order with focus as the cursor (disabled and hidden ones skipped, clamped, no wrap), no row focused seats the first row (Delete: the close anchor retired), activate clicks the focused button once and fires nothing when no row is focused', () => {
    // WRONG IMPL KILLED: rows that include a disabled control (the disabled Cancel in the active
    // phase, the disabled Download until an artifact arrives: focus() on them is a no-op and the
    // cursor sticks) or a hidden Confirm / Keep row while disarmed (a bare "Confirm" one key from
    // Delete); rows that omit Download once it is enabled; a wrap; an activate that routes to the
    // wrong handler (Delete -> Cancel is the difference between starting and aborting a deletion);
    // an activate with no focused row that fires the default; and an op applied again by shape.
    view.show();
    view.render(vmOf());

    expect(walkRows(), 'rows: Download is disabled, Confirm / Keep are hidden').toEqual([
      DELETE_BTN_ID,
      CANCEL_BTN_ID,
      EXPORT_BTN_ID,
    ]);

    // --- no row focused: the first row, for either direction; the ends clamp ---------------------
    blurAll();
    walk(view, move(1));
    expect(focusedId(), 'move +1 with nothing focused: the first row').toBe(DELETE_BTN_ID);
    blurAll();
    walk(view, move(-1));
    expect(focusedId(), 'move -1 with nothing focused: the first row').toBe(DELETE_BTN_ID);
    walk(view, move(-1));
    expect(focusedId(), 'no wrap above the first row').toBe(DELETE_BTN_ID);
    btn(EXPORT_BTN_ID).focus();
    walk(view, move(1));
    expect(focusedId(), 'no wrap below the last row (Download is disabled)').toBe(EXPORT_BTN_ID);

    // --- disabled rows are skipped, enabled ones appear ---------------------------------------
    view.render(vmOf({ cancelEnabled: false }));
    expect(walkRows(), 'a disabled Cancel is not a row').toEqual([DELETE_BTN_ID, EXPORT_BTN_ID]);
    view.render(vmOf({ downloadEnabled: true, exportStatusLabel: 'SYNTHETIC EXPORT COMPLETE' }));
    expect(walkRows(), 'an enabled Download is the last row').toEqual([
      DELETE_BTN_ID,
      CANCEL_BTN_ID,
      EXPORT_BTN_ID,
      DOWNLOAD_BTN_ID,
    ]);
    view.render(vmOf({ confirmPrompt: ARMED }));
    expect(walkRows(), 'armed: Confirm and Keep join the rows, in DOM order').toEqual([
      DELETE_BTN_ID,
      CONFIRM_BTN_ID,
      CONFIRM_CANCEL_BTN_ID,
      CANCEL_BTN_ID,
      EXPORT_BTN_ID,
    ]);

    // --- activate clicks the focused button, once, and only that handler -----------------------
    view.render(vmOf({ downloadEnabled: true }));
    const presses: ReadonlyArray<readonly [string, HandlerName]> = [
      [DELETE_BTN_ID, 'onDeleteRequested'],
      [CANCEL_BTN_ID, 'onCancelDeletion'],
      [EXPORT_BTN_ID, 'onExportRequested'],
      [DOWNLOAD_BTN_ID, 'onExportDownload'],
    ];
    for (const [id, handler] of presses) {
      clearSpies();
      btn(id).focus();
      walk(view, activate());
      expectOnly(handler);
    }

    // --- activate with no row focused: seat the first row, fire nothing --------------------------
    clearSpies();
    blurAll();
    walk(view, activate());
    expect(focusedId(), 'A with no row focused seats the first row').toBe(DELETE_BTN_ID);
    expect(fired(), 'and fires nothing (not even the row it seated)').toEqual([]);
    // uif-16b: the identity-memo segment moved to ui/profileView.test.ts UIF16B.2.
  });

  it('UIF16B.4 CTL8H-4-DEFAULT-NO: arming focuses Keep and never Confirm (from Delete, from another control, from the page), disarming focuses Delete, a focused control that a render disabled goes to the fallback row (the frame`s Close), a re-render with the same vm moves nothing, the open edge moves nothing, and an armed overlay with no focused row seats Keep on move and on A without confirming', () => {
    // WRONG IMPL KILLED: a default-No on the click edge only (the arm edge is a render: the
    // Delete button stays but the player's next Enter lands on whatever holds focus); a focus on
    // Confirm (one Enter deletes the account); a re-seat on every render (the export status
    // changes on every chunk batch and would yank focus from a player's own move to Confirm); a
    // disabled Export that keeps focus (the control stays focused but dead: the player is stuck
    // in a modal whose trap has nothing to hand focus to); a re-seat on the open edge; and an A
    // with nothing focused that fires Confirm.
    // (a) the open edge: a hidden overlay painted armed moves nothing.
    const outside = document.createElement('button');
    outside.id = 'ctl8h-outside';
    document.body.appendChild(outside);
    outside.focus();
    view.render(vmOf({ confirmPrompt: ARMED }));
    expect(document.activeElement, 'a render of a hidden overlay moves no focus').toBe(outside);
    outside.remove();

    // (b) the arm edge, from the Delete button.
    view.show();
    view.render(vmOf());
    btn(DELETE_BTN_ID).focus();
    view.render(vmOf({ confirmPrompt: ARMED }));
    expect(focusedId(), 'armed from Delete: focus on Keep').toBe(CONFIRM_CANCEL_BTN_ID);
    expect(focusedId(), 'never Confirm').not.toBe(CONFIRM_BTN_ID);

    // (c) the arm edge, from a control the render keeps, and from the page.
    view.render(vmOf());
    btn(EXPORT_BTN_ID).focus();
    view.render(vmOf({ confirmPrompt: ARMED }));
    expect(focusedId(), 'armed from Export: focus on Keep').toBe(CONFIRM_CANCEL_BTN_ID);
    view.render(vmOf());
    blurAll();
    view.render(vmOf({ confirmPrompt: ARMED }));
    expect(focusedId(), 'armed with focus on the page: focus on Keep').toBe(CONFIRM_CANCEL_BTN_ID);

    // (d) the disarm edge: back to the button that armed it.
    btn(CONFIRM_BTN_ID).focus();
    view.render(vmOf());
    expect(focusedId(), 'disarmed: focus on Delete').toBe(DELETE_BTN_ID);

    // (e) a plain re-render moves nothing, armed or not.
    btn(EXPORT_BTN_ID).focus();
    view.render(vmOf());
    view.render(vmOf({ exportStatusLabel: 'SYNTHETIC EXPORT INCOMPLETE' }));
    expect(focusedId(), 'unarmed re-renders leave Export focused').toBe(EXPORT_BTN_ID);
    view.render(vmOf({ confirmPrompt: ARMED }));
    btn(CONFIRM_BTN_ID).focus();
    view.render(vmOf({ confirmPrompt: ARMED }));
    view.render(vmOf({ confirmPrompt: ARMED, exportStatusLabel: 'SYNTHETIC EXPORT COMPLETE' }));
    expect(focusedId(), 'the player moved to Confirm: armed re-renders leave it').toBe(
      CONFIRM_BTN_ID,
    );

    // (f) a focused control that a render DISABLED goes to the default row, inside the overlay.
    view.render(vmOf());
    btn(EXPORT_BTN_ID).focus();
    view.render(vmOf({ exportEnabled: false }));
    expect(btn(EXPORT_BTN_ID).disabled, 'precondition: Export is now disabled').toBe(true);
    // uif-16b (named change): was "focus stays inside the overlay ... the default row: the first"
    // (the close anchor). The fallback is the frame's Close (outside this section), never Delete.
    expect(document.activeElement === document.body, 'focus is not dropped to the page').toBe(
      false,
    );
    expect((document.activeElement as HTMLButtonElement).disabled, 'on an enabled control').toBe(
      false,
    );
    expect(focusedId(), 'the fallback row: the frame`s Close').toBe(FALLBACK_ID);
    expect(focusedId(), 'never the first action').not.toBe(DELETE_BTN_ID);
    view.render(vmOf({ downloadEnabled: true }));
    btn(DOWNLOAD_BTN_ID).focus();
    view.render(vmOf({ downloadEnabled: false }));
    expect(focusedId(), 'Download disabled under focus (the reaped export): the fallback').toBe(
      FALLBACK_ID,
    );

    // (g) armed, with no row focused: the default row is Keep.
    view.render(vmOf({ confirmPrompt: ARMED }));
    clearSpies();
    blurAll();
    walk(view, move(1));
    expect(focusedId(), 'armed, nothing focused: move seats Keep, not the first row').toBe(
      CONFIRM_CANCEL_BTN_ID,
    );
    blurAll();
    walk(view, move(-1));
    expect(focusedId(), 'armed, nothing focused: move -1 seats Keep too').toBe(
      CONFIRM_CANCEL_BTN_ID,
    );
    blurAll();
    walk(view, activate());
    expect(focusedId(), 'armed, nothing focused: A seats Keep').toBe(CONFIRM_CANCEL_BTN_ID);
    expect(fired(), 'and confirms nothing, cancels nothing').toEqual([]);
    expect(spies.onDeleteConfirmed).not.toHaveBeenCalled();
  });

  it('UIF16B.1 the section is constructed under #frame-layer when present, else under #game-screen, else directly under <body>, carries mr-button-rows and NOT mr-frame / mr-shell, with all its controls inside it', () => {
    // INTENTIONAL CHANGE (uif-16b): was CTL8H-4-B3-ANCHOR, "... carries the classes mr-frame and
    // mr-shell". The construction anchor is unchanged (ProfileView re-parents the root).
    // WRONG IMPL KILLED: an overlay appended to <body> whatever the page has (fixed + inset:0
    // over the canvas instead of a frame in the game screen: B3); an anchor by a parent id alone;
    // a frame-layer lookup that only works inside #game-screen; a lookup that prefers
    // #game-screen when #frame-layer exists; a missing class; children left outside the overlay.
    const div = (id: string): HTMLElement => {
      const node = document.createElement('div');
      node.id = id;
      return node;
    };
    const build = (...nodes: HTMLElement[]): HTMLElement => {
      document.body.replaceChildren(...nodes);
      const fresh = makePrivacyView(spies);
      expect(fresh.visible, 'constructed hidden').toBe(false);
      const overlay = el(OVERLAY_ID);
      expect(overlay.classList.contains('mr-frame'), 'no class mr-frame').toBe(false);
      expect(overlay.classList.contains('mr-shell'), 'no class mr-shell').toBe(false);
      expect(overlay.classList.contains('mr-button-rows'), 'class mr-button-rows').toBe(true);
      for (const id of ALL_PRIVACY_IDS) {
        if (id === OVERLAY_ID) continue;
        expect(overlay.contains(el(id)), `#${id} is inside the overlay`).toBe(true);
      }
      return overlay;
    };

    const gameScreen = div('game-screen');
    const frameLayer = div('frame-layer');
    gameScreen.appendChild(frameLayer);
    let overlay = build(gameScreen, div('app'));
    expect(frameLayer.contains(overlay), 'under #frame-layer').toBe(true);
    expect(gameScreen.contains(overlay), 'and so inside #game-screen').toBe(true);
    expect(overlay.parentElement, 'not parked on <body>').not.toBe(document.body);

    const lonely = div('game-screen');
    overlay = build(lonely, div('app'));
    expect(lonely.contains(overlay), 'else under #game-screen').toBe(true);

    const looseLayer = div('frame-layer');
    overlay = build(div('app'), looseLayer);
    expect(looseLayer.contains(overlay), 'a lone #frame-layer is still the anchor').toBe(true);

    const app = div('app');
    overlay = build(app);
    expect(overlay.parentElement, 'else directly under <body>').toBe(document.body);
    expect(app.contains(overlay), 'and not inside an unrelated node').toBe(false);
  });

  it('CTL8H-RT-PRIVACY-NO-STEAL: a render of an open frame never moves focus that is on the page behind it (a sentinel outside the frame across the arm edge, the disarm edge, a render that disables a control and a plain re-render) nor focus on <body> (an unarmed or armed same-vm re-render, a status-only re-render, a render that disables a control), and a disarm while Delete is disabled seats no row', () => {
    // WRONG IMPL KILLED: a #reseat without its "focus outside the overlay -> return" guard (any
    // focused element that is not a row reads as "a control the render disabled" and is yanked
    // to the first row, or to Keep / Delete on an edge); <body> treated as a focused row (`active`
    // passed to reseatRow instead of null) or a reseatRow that no longer tells "the page" (null)
    // from "a disabled control" (the first row is seated by every plain re-render while focus is
    // on the page: the deletion countdown re-renders every second); and a disarm that, with Delete
    // disabled, falls back to the last or the first row instead of seating nothing.
    const open = (vm: PrivacyViewModel): void => {
      blurAll();
      sweepA11y();
      document.body.replaceChildren();
      view = makePrivacyView(spies);
      view.show();
      view.render(vm);
    };
    const parked = (): HTMLButtonElement => {
      const sentinel = document.createElement('button');
      sentinel.id = 'ctl8h-rt-sentinel';
      document.body.appendChild(sentinel);
      sentinel.focus();
      expect(document.activeElement, 'precondition: focus is on the page behind the frame').toBe(
        sentinel,
      );
      return sentinel;
    };

    // --- a focused element OUTSIDE the frame ---------------------------------------------------
    open(vmOf());
    let sentinel = parked();
    view.render(vmOf({ confirmPrompt: ARMED }));
    expect(document.activeElement, 'the arm edge leaves focus outside the frame alone').toBe(
      sentinel,
    );

    open(vmOf({ confirmPrompt: ARMED }));
    sentinel = parked();
    view.render(vmOf());
    expect(document.activeElement, 'the disarm edge leaves focus outside the frame alone').toBe(
      sentinel,
    );

    open(vmOf());
    sentinel = parked();
    view.render(vmOf({ exportEnabled: false }));
    expect(btn(EXPORT_BTN_ID).disabled, 'precondition: the render disabled Export').toBe(true);
    expect(document.activeElement, 'a render that disables a control leaves outside focus').toBe(
      sentinel,
    );

    open(vmOf());
    sentinel = parked();
    view.render(vmOf());
    view.render(vmOf({ statusLabel: 'SYNTHETIC TICK' }));
    expect(document.activeElement, 'a plain re-render leaves outside focus alone').toBe(sentinel);

    // --- focus on <body> ----------------------------------------------------------------------
    open(vmOf());
    expect(document.activeElement, 'precondition: focus is on the page').toBe(document.body);
    view.render(vmOf());
    expect(document.activeElement, 'an unarmed same-vm re-render seats no row').toBe(document.body);
    view.render(vmOf({ statusLabel: 'SYNTHETIC TICK' }));
    expect(document.activeElement, 'a status-only re-render seats no row').toBe(document.body);
    view.render(vmOf({ exportStatusLabel: 'SYNTHETIC EXPORT COMPLETE' }));
    expect(document.activeElement, 'an export-status re-render seats no row').toBe(document.body);
    view.render(vmOf({ exportEnabled: false }));
    expect(document.activeElement, 'a render that disables Export seats nothing for the page').toBe(
      document.body,
    );

    open(vmOf({ confirmPrompt: ARMED }));
    blurAll(); // the arm edge of open() seated Keep; put focus back on the page
    expect(document.activeElement, 'precondition: focus is on the page').toBe(document.body);
    view.render(vmOf({ confirmPrompt: ARMED }));
    expect(document.activeElement, 'an armed same-vm re-render seats no row').toBe(document.body);
    view.render(vmOf({ confirmPrompt: ARMED, statusLabel: 'SYNTHETIC TICK' }));
    expect(document.activeElement, 'an armed status-only re-render seats no row').toBe(
      document.body,
    );

    // --- a disarm while Delete is disabled: Delete is not a row, so nothing is seated -----------
    open(vmOf({ confirmPrompt: ARMED }));
    btn(CONFIRM_BTN_ID).focus();
    expect(focusedId(), 'precondition: focus is on Confirm').toBe(CONFIRM_BTN_ID);
    view.render(vmOf({ deleteEnabled: false }));
    expect(btn(DELETE_BTN_ID).disabled, 'precondition: Delete is disabled').toBe(true);
    expect(focusedId(), 'the disarm does not fall back to the last row').not.toBe(EXPORT_BTN_ID);
    // uif-16b (named change): the first row is Cancel now (the close anchor retired); and a
    // disarm never uses the fallback either (reseatRow's disarm rule seats nothing).
    expect(focusedId(), 'nor to the first row').not.toBe(CANCEL_BTN_ID);
    expect(focusedId(), 'nor to the fallback').not.toBe(FALLBACK_ID);
    expect(focusedId(), 'nor to the disabled Delete').not.toBe(DELETE_BTN_ID);
  });

  it('UIF16B.4 fallbackRow: a render that disables or hides the FOCUSED control while unarmed seats fallbackRow(), never the section`s first action; armed it seats Keep; with no fallbackRow handler the section seats nothing rather than Delete', () => {
    // WRONG IMPL KILLED: the pre-uif-16b reseat to the first row (Delete: a second Enter starts
    // an account deletion); a fallback consulted while armed (Keep must win); a fallback read
    // once at construction (main.ts wires the frame's Close after building the section); a
    // section that, without a fallback, falls back to its first action.
    view.show();
    view.render(vmOf());
    btn(CANCEL_BTN_ID).focus();
    view.render(vmOf({ cancelEnabled: false }));
    expect(focusedId(), 'Cancel disabled under focus: the fallback').toBe(FALLBACK_ID);

    view.render(vmOf({ confirmPrompt: ARMED }));
    btn(EXPORT_BTN_ID).focus();
    view.render(vmOf({ confirmPrompt: ARMED, exportEnabled: false }));
    expect(focusedId(), 'armed: Keep, not the fallback').toBe(CONFIRM_CANCEL_BTN_ID);

    // No fallbackRow handler at all: nothing is seated, and certainly not Delete.
    sweepA11y();
    document.body.replaceChildren();
    const bare = new PrivacyView(spies as unknown as PrivacyViewHandlers);
    bare.show();
    bare.render(vmOf());
    btn(EXPORT_BTN_ID).focus();
    bare.render(vmOf({ exportEnabled: false }));
    expect(focusedId(), 'no fallback: never the first action').not.toBe(DELETE_BTN_ID);
    expect(focusedId(), 'nor the next action').not.toBe(CANCEL_BTN_ID);
  });
});

// ---------------------------------------------------------------------------
// The control that removes the player from this world: its nodes, its own confirm and its focus.
// ---------------------------------------------------------------------------

describe('PrivacyView: the control that removes the player from this world', () => {
  const PROMPT = 'SYNTHETIC UNBIND PROMPT';
  const DELETE_PROMPT = 'SYNTHETIC CONFIRM PROMPT';
  const linked = (overrides: Partial<PrivacyViewModel> = {}): PrivacyViewModel =>
    vmOf({ unbindShown: true, unbindEnabled: true, ...overrides });
  const armedVm = (overrides: Partial<PrivacyViewModel> = {}): PrivacyViewModel =>
    linked({ unbindPrompt: PROMPT, ...overrides });
  const deleteArmedVm = (): PrivacyViewModel => linked({ confirmPrompt: DELETE_PROMPT });
  const focusedId = (): string => (document.activeElement as HTMLElement | null)?.id ?? '';
  const rowIds = (): string[] => view.sectionRows().map((row) => row.id);
  const copy = (key: string): string => {
    const value = (CATALOG_EN as unknown as Readonly<Record<string, unknown>>)[key];
    if (typeof value !== 'string') throw new Error(`catalog.en has no plain entry for '${key}'`);
    return value;
  };

  beforeEach(() => {
    document.body.replaceChildren();
    spies = freshSpies();
    view = makePrivacyView(spies);
    view.show();
    view.render(linked());
  });

  afterEach(() => {
    sweepA11y();
    document.body.replaceChildren();
  });

  it('the control is on screen only while the view model shows it, and is a row only then rb-195.1', () => {
    view.render(vmOf());
    expect(el(UNBIND_BTN_ID).style.display, 'no world link').toBe('none');
    expect(rowIds()).not.toContain(UNBIND_BTN_ID);
    view.render(linked());
    expectReachableControl(UNBIND_BTN_ID, 'SYNTHETIC UNBIND', true);
    expect(rowIds()).toContain(UNBIND_BTN_ID);
    view.render(vmOf());
    expect(el(UNBIND_BTN_ID).style.display, 'the link is gone').toBe('none');
  });

  it('the control and its confirm stand between the download button and the notice, in order rb-195.1', () => {
    const ids = Array.from(el(OVERLAY_ID).children).map((child) => child.id);
    expect(ids.slice(ids.indexOf(DOWNLOAD_BTN_ID), ids.indexOf(NOTICE_ID) + 1)).toEqual([
      DOWNLOAD_BTN_ID,
      UNBIND_BTN_ID,
      UNBIND_PROMPT_ID,
      UNBIND_CONFIRM_BTN_ID,
      UNBIND_KEEP_BTN_ID,
      NOTICE_ID,
    ]);
  });

  it('a link lost under a focused control moves the focus to the fallback row, never to an action rb-195.1', () => {
    btn(UNBIND_BTN_ID).focus();
    view.render(vmOf());
    expect(focusedId()).toBe(FALLBACK_ID);
  });

  it('pressing the control asks for the confirm and nothing else rb-195.2', () => {
    clearSpies();
    btn(UNBIND_BTN_ID).click();
    expectOnly('onUnbindRequested');
  });

  it('the prompt and its two answers are on screen only while the unbind is armed, and the deletion confirm stays hidden rb-195.2', () => {
    const parts = [UNBIND_PROMPT_ID, UNBIND_CONFIRM_BTN_ID, UNBIND_KEEP_BTN_ID];
    const shown = (): boolean[] => parts.map((id) => hiddenAncestorOf(el(id)) === null);
    expect(shown(), 'idle').toEqual([false, false, false]);

    view.render(armedVm());
    expect(shown(), 'armed').toEqual([true, true, true]);
    expect(el(UNBIND_PROMPT_ID).tagName).toBe('P');
    expect(el(UNBIND_PROMPT_ID).textContent).toBe(PROMPT);
    expectReachableControl(UNBIND_CONFIRM_BTN_ID, copy('privacy.unbind.confirm'), true);
    expectReachableControl(UNBIND_KEEP_BTN_ID, copy('privacy.unbind.keep'), true);
    for (const id of [CONFIRM_ID, CONFIRM_BTN_ID, CONFIRM_CANCEL_BTN_ID]) {
      expect(el(id).style.display, `#${id} belongs to the deletion`).toBe('none');
    }

    view.render(deleteArmedVm());
    expect(shown(), 'the deletion is the armed one').toEqual([false, false, false]);
    expect(el(CONFIRM_ID).style.display, 'control: the deletion prompt is shown').toBe('');
  });

  it('Keep disarms and fires nothing else rb-195.2', () => {
    view.render(armedVm());
    clearSpies();
    btn(UNBIND_KEEP_BTN_ID).click();
    expectOnly('onConfirmCancelled');
  });

  it('the confirm button fires the unbind confirm and nothing else rb-195.3', () => {
    view.render(armedVm());
    clearSpies();
    btn(UNBIND_CONFIRM_BTN_ID).click();
    expectOnly('onUnbindConfirmed');
  });

  it('while the unbind is armed the section counts as armed and its default row is that Keep rb-195.2', () => {
    expect(view.armed, 'idle').toBe(false);
    view.render(armedVm());
    expect(view.armed).toBe(true);
    expect(view.defaultRow()).toBe(el(UNBIND_KEEP_BTN_ID));
    view.render(deleteArmedVm());
    expect(view.armed, 'the deletion armed').toBe(true);
    expect(view.defaultRow()).toBe(el(CONFIRM_CANCEL_BTN_ID));
    view.render(linked());
    expect(view.armed, 'disarmed').toBe(false);
  });

  it.each([
    ['the control', UNBIND_BTN_ID],
    ['another control', EXPORT_BTN_ID],
    ['the page', undefined],
  ])('arming from %s moves the focus to that Keep rb-195.2', (_label, from) => {
    if (from !== undefined) btn(from).focus();
    view.render(armedVm());
    expect(focusedId()).toBe(UNBIND_KEEP_BTN_ID);
  });

  it('going from one armed confirm to the other, either way, moves the focus to the new Keep rb-195.2', () => {
    view.render(deleteArmedVm());
    expect(focusedId(), 'precondition: the deletion Keep').toBe(CONFIRM_CANCEL_BTN_ID);
    btn(UNBIND_BTN_ID).focus();
    view.render(armedVm());
    expect(focusedId(), 'deletion to unbind').toBe(UNBIND_KEEP_BTN_ID);
    btn(DELETE_BTN_ID).focus();
    view.render(deleteArmedVm());
    expect(focusedId(), 'unbind to deletion').toBe(CONFIRM_CANCEL_BTN_ID);
  });

  it('a re-render of an armed unbind leaves the focus where the player moved it rb-195.2', () => {
    view.render(armedVm());
    btn(UNBIND_CONFIRM_BTN_ID).focus();
    view.render(armedVm({ statusLabel: 'SYNTHETIC TICK' }));
    expect(focusedId()).toBe(UNBIND_CONFIRM_BTN_ID);
  });

  it('disarming moves the focus back to the control that armed the confirm, also after a switch rb-195.2', () => {
    view.render(armedVm());
    view.render(linked());
    expect(focusedId(), 'the unbind was armed').toBe(UNBIND_BTN_ID);
    view.render(deleteArmedVm());
    view.render(armedVm());
    view.render(linked());
    expect(focusedId(), 'deletion, then unbind').toBe(UNBIND_BTN_ID);
    view.render(armedVm());
    view.render(deleteArmedVm());
    view.render(linked());
    expect(focusedId(), 'unbind, then deletion').toBe(DELETE_BTN_ID);
  });

  it.each([
    ['disabled by the call in flight', linked({ unbindEnabled: false })],
    ['hidden with the lost link', vmOf()],
  ])('disarming with the control %s moves the focus to no other row rb-195.3', (_label, vm) => {
    view.render(armedVm());
    btn(UNBIND_CONFIRM_BTN_ID).focus();
    const focusSpies = [
      DELETE_BTN_ID,
      CANCEL_BTN_ID,
      EXPORT_BTN_ID,
      UNBIND_BTN_ID,
      CONFIRM_CANCEL_BTN_ID,
      UNBIND_KEEP_BTN_ID,
    ].map((id) => vi.spyOn(btn(id), 'focus'));
    const fallbackFocus = vi.spyOn(fallbackStandin(), 'focus');
    view.render(vm);
    for (const spy of [...focusSpies, fallbackFocus]) expect(spy).not.toHaveBeenCalled();
  });

  it('hiding the section disarms the model, and a re-open shows no unbind confirm rb-195.2', () => {
    let state = rb52State([
      { kind: 'world-link-changed', held: true },
      { kind: 'unbind-requested' },
    ]);
    spies.onDismissed.mockImplementation(() => {
      state = privacyStep(state, { kind: 'confirm-cancelled' }).next;
    });
    view.render(buildPrivacyViewModel(state));
    expect(view.armed, 'precondition: armed on screen').toBe(true);
    clearSpies();
    view.hide();
    expectOnly('onDismissed');
    view.show();
    view.render(buildPrivacyViewModel(state));
    expect(view.armed).toBe(false);
    expect(hiddenAncestorOf(el(UNBIND_CONFIRM_BTN_ID))).toBe(`#${UNBIND_CONFIRM_BTN_ID}`);
    expect(hiddenAncestorOf(el(UNBIND_BTN_ID)), 'the control is still offered').toBeNull();
  });
});

// ---------------------------------------------------------------------------
// uif-16a (UIF16A.1, UIF16A.2): the privacy view as a RowSection, walked through the interface.
// ---------------------------------------------------------------------------

describe('PrivacyView uif-16a: the shared section interface', () => {
  const ARMED16 = 'SYNTHETIC ARE YOU SURE';
  const move16 = (delta: -1 | 1): RowOp => ({ kind: 'move', delta });
  const activate16 = (): RowOp => ({ kind: 'activate' });
  const focusedId16 = (): string => (document.activeElement as HTMLElement | null)?.id ?? '';
  const blur16 = (): void => (document.activeElement as HTMLElement | null)?.blur();
  const ids16 = (els: readonly HTMLElement[]): string[] => els.map((e) => e.id);
  const byId16 = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
  const override16 = (patch: Partial<RowSection>): void => {
    Object.assign(view as unknown as object, patch);
  };

  beforeEach(() => {
    document.body.replaceChildren();
    spies = freshSpies();
    view = makePrivacyView(spies);
    view.show();
    view.render(vmOf());
    blur16();
  });
  afterEach(() => {
    sweepA11y();
    document.body.replaceChildren();
  });

  it('UIF16A.1 sectionRoot is the identical #privacy-overlay element and the view is assignable to RowSection', () => {
    const section: RowSection = view;
    expect(section.sectionRoot).toBe(document.getElementById('privacy-overlay'));
  });

  it('UIF16A.1 sectionRows is the shown, enabled buttons in DOM order: idle, armed, and with a control disabled', () => {
    // uif-16b (named change): every list below loses `privacy-close-btn` (the anchor retired).
    expect(ids16(view.sectionRows()), 'idle').toEqual([
      DELETE_BTN_ID,
      CANCEL_BTN_ID,
      EXPORT_BTN_ID,
    ]);
    view.render(vmOf({ confirmPrompt: ARMED16 }));
    expect(
      ids16(view.sectionRows()),
      'armed: Confirm and Keep join, between Delete and Cancel',
    ).toEqual([DELETE_BTN_ID, CONFIRM_BTN_ID, CONFIRM_CANCEL_BTN_ID, CANCEL_BTN_ID, EXPORT_BTN_ID]);
    view.render(vmOf({ deleteEnabled: false, downloadEnabled: true }));
    expect(
      ids16(view.sectionRows()),
      'Delete disabled is excluded, Download enabled is included',
    ).toEqual([CANCEL_BTN_ID, EXPORT_BTN_ID, DOWNLOAD_BTN_ID]);
  });

  it('UIF16A.1 sectionRows drops an ENABLED but display:none button, and a move from its DOM neighbour skips it', () => {
    // The real render disables every button it hides, so the display half of the filter needs a
    // forged control: enabled, yet hidden. Idle rows are [delete, cancel, export].
    const cancel = byId16(CANCEL_BTN_ID) as HTMLButtonElement;
    cancel.style.display = 'none';
    expect(cancel.disabled, 'precondition: the forged button is still enabled').toBe(false);
    expect(ids16(view.sectionRows()), 'a hidden enabled button is not a row').toEqual([
      DELETE_BTN_ID,
      EXPORT_BTN_ID,
    ]);
    byId16(DELETE_BTN_ID).focus();
    walk(view, move16(1));
    expect(focusedId16(), 'a move from the preceding row skips the hidden one').toBe(EXPORT_BTN_ID);
  });

  it('UIF16A.1 defaultRow is Keep while the deletion confirm is armed, else the first row (Delete since the close anchor retired; none when every control is refused)', () => {
    expect(view.defaultRow(), 'idle').toBe(byId16(DELETE_BTN_ID));
    view.render(vmOf({ confirmPrompt: ARMED16 }));
    expect(view.defaultRow(), 'armed').toBe(byId16(CONFIRM_CANCEL_BTN_ID));
    view.render(vmOf());
    expect(view.defaultRow(), 'disarmed again').toBe(byId16(DELETE_BTN_ID));
    view.render(vmOf({ deleteEnabled: false, cancelEnabled: false, exportEnabled: false }));
    expect(view.defaultRow(), 'every control refused: no default (the frame`s Close)').toBe(
      undefined,
    );
  });

  // uif-16b (named change): the UIF16A.2 tests below drove `view.applyRowOp`, which retires; they
  // now drive the `walk` helper (the frame's rule over this section). The frame walk itself is
  // gated in ui/profileView.test.ts UIF16B.2.
  it('UIF16A.2 the section walk seats defaultRow() when no row is focused: an overridden default wins', () => {
    override16({ defaultRow: () => byId16(EXPORT_BTN_ID) });
    blur16();
    walk(view, move16(1));
    expect(focusedId16(), 'the override, not a private Keep / first-row fallback').toBe(
      EXPORT_BTN_ID,
    );
    blur16();
    walk(view, activate16());
    expect(focusedId16()).toBe(EXPORT_BTN_ID);
    expect(spies.onExportRequested, 'seating presses nothing').not.toHaveBeenCalled();
  });

  it('UIF16A.2 the section walk follows the rows sectionRows() returns: an overridden list sets the order, the clamp and what A presses', () => {
    // Real rows: [delete, cancel, export]. Override: export first, cancel second.
    override16({ sectionRows: () => [byId16(EXPORT_BTN_ID), byId16(CANCEL_BTN_ID)] });
    byId16(EXPORT_BTN_ID).focus();
    walk(view, move16(1));
    expect(focusedId16(), 'down from the first overridden row').toBe(CANCEL_BTN_ID);
    walk(view, move16(1));
    expect(focusedId16(), 'clamped at the last overridden row, no wrap').toBe(CANCEL_BTN_ID);
    walk(view, move16(-1));
    walk(view, activate16());
    expect(
      spies.onExportRequested,
      'A presses the focused overridden row once',
    ).toHaveBeenCalledTimes(1);

    // A real row the interface does not list is not a row: no press.
    clearSpies();
    byId16(DELETE_BTN_ID).focus();
    walk(view, activate16());
    expect(
      spies.onDeleteRequested,
      'A on an unlisted control presses nothing',
    ).not.toHaveBeenCalled();
  });

  it('UIF16A.2 through the real interface: focus on the page while armed seats Keep and presses nothing; the clamp holds at both ends', () => {
    view.render(vmOf({ confirmPrompt: ARMED16 }));
    blur16();
    walk(view, activate16());
    expect(focusedId16(), 'armed, nothing focused: A seats Keep').toBe(CONFIRM_CANCEL_BTN_ID);
    expect(spies.onDeleteConfirmed, 'and confirms nothing').not.toHaveBeenCalled();
    expect(spies.onConfirmCancelled, 'and does not press Keep either').not.toHaveBeenCalled();

    byId16(EXPORT_BTN_ID).focus();
    walk(view, move16(1));
    expect(focusedId16(), 'no wrap past the last row').toBe(EXPORT_BTN_ID);
    byId16(DELETE_BTN_ID).focus();
    walk(view, move16(-1));
    expect(focusedId16(), 'no wrap past the first row').toBe(DELETE_BTN_ID);
  });

  it('UIF16B.4 the render-time reseat reads sectionRows(): a focused control the interface does not list is moved to the fallback row (the frame`s Close) on a plain re-render, never to the first row', () => {
    // INTENTIONAL CHANGE (uif-16b): was UIF16A.2 "... is moved to its first row". The unarmed
    // third reseat rule now seats fallbackRow() (plan § Sections, privacy).
    byId16(DELETE_BTN_ID).focus();
    view.render(vmOf());
    expect(
      focusedId16(),
      'precondition: the real rows keep Delete, so a plain re-render moves nothing',
    ).toBe(DELETE_BTN_ID);
    override16({ sectionRows: () => [byId16(EXPORT_BTN_ID), byId16(CANCEL_BTN_ID)] });
    view.render(vmOf());
    expect(focusedId16(), 'the interface does not list Delete: the fallback').toBe(FALLBACK_ID);
    expect(focusedId16(), 'not the first listed row').not.toBe(EXPORT_BTN_ID);
  });

  it('UIF16B.1 the section leads with h2.mr-section-header#privacy-title as its first element child, reading privacy.title', () => {
    // WRONG IMPL KILLED: a header without the class; a header that is not the first child (the
    // retired close anchor or the status line above it); a header text hard-coded.
    const title = byId16(TITLE_ID);
    expect(el(OVERLAY_ID).firstElementChild, 'the header leads the section').toBe(title);
    expect(title.tagName).toBe('H2');
    expect(title.classList.contains('mr-section-header'), 'the section-header class').toBe(true);
    const want = (CATALOG_EN as unknown as Readonly<Record<string, unknown>>)['privacy.title'];
    expect(typeof want, 'ANTI-VACUITY: a catalogue title').toBe('string');
    expect(title.textContent).toBe(want);
    expect(hiddenAncestorOf(title), 'on screen').toBeNull();
  });

  it('UIF16B.4 armed is public and true exactly while the deletion confirm is armed; hide() still calls onDismissed once', () => {
    // WRONG IMPL KILLED: `armed` left private (ProfileView.defaultRow cannot prefer Keep); one
    // stuck after a disarm; a hide() that lost its dismissal now that the frame also hides it.
    expect(view.armed, 'idle').toBe(false);
    view.render(vmOf({ confirmPrompt: ARMED16 }));
    expect(view.armed, 'armed').toBe(true);
    view.render(vmOf());
    expect(view.armed, 'disarmed').toBe(false);
    clearSpies();
    view.hide();
    expect(spies.onDismissed).toHaveBeenCalledTimes(1);
  });

  it('UIF16B.2 the section no longer walks itself: it has no applyRowOp', () => {
    // WRONG IMPL KILLED: a section that keeps `applyRowOp` + `#lastOp` (a second identity memo
    // over the frame's token, or a section-scoped walk clamping at the section edge).
    expect('applyRowOp' in view, 'no section-level applyRowOp').toBe(false);
  });
});
