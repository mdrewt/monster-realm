// @vitest-environment happy-dom
/**
 * main.noticesRt.test.ts: the ctl-13 red-team's mutant-killing cases, promoted beside
 * main.notices.test.ts (a dismissed banner's request is still answerable with Y; a request is
 * announced once; F8 does not relist a dismissed error; a held walk key does not resume across the
 * request sheet; the sheet's chips; and Y then Enter twice answers once). Same harness as
 * main.notices.test.ts:
 *
 * main.notices.test.ts: incoming requests as NOTICES through a booted main.ts (ctl-13, CTL13.2 and
 * CTL13.3). An incoming trade or challenge opens nothing and moves no focus: it shows a banner
 * (`#notice-banner`, in the hint bar) and badges the Start chip and the menu's Social row. Y at the
 * world, with no target, opens that request's action sheet (Accept / Decline / View, on Accept), so
 * Y then Enter answers it; B at the world dismisses the top notice (the error toast, then the
 * banner).
 *
 * SOURCE OF TRUTH: specs/monster-realm-v2/M-postgate-console-controls.spec.md §ctl-13;
 * memory/projects/monster-realm-ctl-13-plan.md (REV 2).
 *
 * The views are the REAL ones (nothing replaced but the wasm pkg, the connection, telemetry and
 * the world renderer): the case reads what a player sees (the shown roots, the banner, the chip
 * badge, the menu rows, the world sheet's rows, the error toast) and what the booted page sends
 * (the stubbed reducers record their name and exact arguments).
 *
 * Harness: main.remap.test.ts's pattern, copied and trimmed (vi.resetModules + a fresh import per
 * boot, recorded window / document listeners detached in teardown, one controllable clock, a
 * controllable rAF, the real client/index.html shell mounted first). Every press is a keydown and
 * its keyup 5 ms later on ONE running clock; the stubbed apply_move is a real one-tile step so a
 * movement press is visible as an `enqueueMove`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectionRecordingMock,
  mountIndexHtmlShell,
  telemetryMock,
  wasmPkgWalkingMock,
  worldRendererMock,
} from '../test-util/mainBootHarness';
import type { WasmMoveInput } from './convert/convert';
import type { ConnectionOptions } from './net/connection';
import type { StoreBattleChallenge, StoreTradeSession } from './net/store';
import { tf } from './ui/i18n/resolver';

const H = vi.hoisted(() => ({
  identity: 'ab'.repeat(32),
  connectOpts: null as ConnectionOptions | null,
  /** Every enqueueMove the client issued. */
  sends: [] as unknown[],
  /** Every other reducer call, oldest first, with the exact argument object it received. */
  calls: [] as Array<{ name: string; args: unknown }>,
  /** What the stubbed wasm `interact_candidates_coded` answers: no candidate by default. */
  interact: ((..._args: unknown[]) => []) as (...args: unknown[]) => unknown,
}));

vi.mock('../../client-wasm/pkg/client_wasm.js', () =>
  wasmPkgWalkingMock({ interact: (...args: unknown[]) => H.interact(...args) }),
);

vi.mock('./net/connection', () => connectionRecordingMock(H));

vi.mock('./observability/telemetry', async (importOriginal) =>
  telemetryMock(await importOriginal<typeof import('./observability/telemetry')>()),
);

vi.mock('./render/world', () => worldRendererMock());

// --- harness ------------------------------------------------------------------------------
interface Recorded {
  readonly target: EventTarget;
  readonly type: string;
  readonly handler: EventListenerOrEventListenerObject | null;
  readonly options?: boolean | AddEventListenerOptions;
}
let recorded: Recorded[] = [];
const restorers: Array<() => void> = [];

function recordListeners(target: EventTarget): void {
  const own = Object.getOwnPropertyDescriptor(target, 'addEventListener');
  const original = target.addEventListener.bind(target);
  (target as unknown as { addEventListener: typeof original }).addEventListener = (
    type: string,
    handler: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) => {
    recorded.push({ target, type, handler, options });
    original(type, handler, options);
  };
  restorers.push(() => {
    if (own !== undefined) Object.defineProperty(target, 'addEventListener', own);
    else delete (target as unknown as { addEventListener?: unknown }).addEventListener;
  });
}

const clock = { t: 0 };
let rafCallback: FrameRequestCallback | null = null;
let opts: ConnectionOptions;
/** The ONE running clock of this file: every press, batch and frame moves it on. */
let T = 1000;
const next = (ms: number): number => {
  T += ms;
  return T;
};

function teardown(): void {
  for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
  recorded = [];
  while (restorers.length > 0) restorers.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rafCallback = null;
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  document.body.replaceChildren();
}

async function boot(): Promise<void> {
  H.connectOpts = null;
  H.sends = [];
  H.calls = [];
  H.interact = () => [];
  T = 1000;
  clock.t = T;
  localStorage.clear();
  vi.spyOn(performance, 'now').mockImplementation(() => clock.t);
  recorded = [];
  mountIndexHtmlShell();
  recordListeners(window);
  recordListeners(document);
  rafCallback = null;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
    rafCallback = cb;
    return 0;
  });
  vi.resetModules();
  await import('./main');
  opts = await vi.waitFor(
    () => {
      if (H.connectOpts === null) throw new Error('connect() not reached yet');
      return H.connectOpts;
    },
    { timeout: 5_000, interval: 5 },
  );
}

async function bootReady(): Promise<void> {
  await boot();
  opts.onReady(H.identity);
}

/** Run one frame on the running clock (it re-arms in `finally`). */
function frame(ms = 50): void {
  const cb = rafCallback;
  if (cb === null) throw new Error('no rAF callback armed');
  rafCallback = null;
  clock.t = next(ms);
  cb(clock.t);
  expect(rafCallback, 'frame did not re-arm requestAnimationFrame').not.toBeNull();
}

const EID = 7n;
const BOB = 'bb'.repeat(32);
const CAROL = 'cc'.repeat(32);

/** Deliver one authoritative batch: the own player + character at (2, 6), every send acked. */
function batch(): void {
  clock.t = next(50);
  opts.store.upsertPlayer({
    identity: H.identity,
    entityId: EID,
    name: 'P',
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });
  opts.store.upsertCharacter(
    {
      entityId: EID,
      zoneId: 0,
      tileX: 2,
      tileY: 6,
      facing: 'East',
      action: 'Idle',
      moveStartedAtMs: 0n,
      moveQueue: [] as WasmMoveInput[],
      ackedSeq: BigInt(H.sends.length),
      writtenAtMs: 0n,
      held: false,
    },
    clock.t,
  );
  opts.store.flushBatch();
}

function seedPlayer(identity: string, name: string, entityId: bigint): void {
  opts.store.upsertPlayer({
    identity,
    entityId,
    name,
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });
}

/** An incoming, untouched SESSION `from` opened with the booted player. */
const sessionFrom = (from: string, sessionId: bigint, createdAtMs: bigint): StoreTradeSession => ({
  sessionId,
  opener: from,
  partner: H.identity,
  openerOffer: { monsterIds: [], items: [], currency: 0n, cards: [] },
  partnerOffer: { monsterIds: [], items: [], currency: 0n, cards: [] },
  openerConfirmed: false,
  partnerConfirmed: false,
  revision: 1n,
  createdAtMs,
});

/** A Pending challenge from `from` to the booted player. */
const challengeFrom = (
  from: string,
  challengeId: bigint,
  createdAtMs: bigint,
): StoreBattleChallenge => ({
  challengeId,
  challenger: from,
  target: H.identity,
  challengerPartyIds: [],
  status: 'Pending',
  createdAtMs,
});

/** One keydown and its keyup, on the running clock; returns the keydown. */
function press(code: string, init: KeyboardEventInit = {}): KeyboardEvent {
  clock.t = next(50);
  const down = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(down);
  clock.t = next(5);
  window.dispatchEvent(
    new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true, ...init }),
  );
  return down;
}

// The default keys: Y is KeyF, A is Enter, B is Backspace.
const Y = 'KeyF';
const A = 'Enter';
const B = 'Backspace';

/** Raise the error toast the way a page error does: an uncaught `error` event on the window. */
function raiseError(message: string): void {
  window.dispatchEvent(new ErrorEvent('error', { message, error: new Error(message) }));
}

/** One zero-delay macrotask: a settled reducer promise and overlayA11y's deferred focus. */
const flush = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

const isShown = (el: Element): boolean => {
  for (let n: Element | null = el; n instanceof HTMLElement; n = n.parentElement) {
    if (n.style.display === 'none' || n.hidden) return false;
  }
  return true;
};
const byId = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`#${id} is not in the document`);
  return el;
};
const shownById = (id: string): boolean => isShown(byId(id));

/** The banner as the player sees it: its text when it is on screen, else null. */
const bannerText = (): string | null => {
  const el = document.getElementById('notice-banner');
  return el !== null && isShown(el) ? (el.textContent ?? '') : null;
};
/** The world sheet's rows, in order. */
const sheetRows = (): string[] =>
  [...document.querySelectorAll('#interact-prompt [role="option"]')].map(
    (el) => el.textContent ?? '',
  );
const sheetShown = (): boolean => shownById('interact-prompt') && sheetRows().length > 0;

const down = (code: string): void => {
  clock.t = next(50);
  window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true }));
};
const up = (code: string): void => {
  clock.t = next(5);
  window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true }));
};

describe('RT extra (ctl-13)', { sequential: true }, () => {
  afterEach(teardown);

  it('RT-M01: Y answers a request whose banner was dismissed', async () => {
    await bootReady();
    seedPlayer(BOB, 'Bob', 8n);
    seedPlayer(CAROL, 'Carol', 9n);
    opts.store.reconcileTradeSessionsFromView([sessionFrom(BOB, 11n, 1_000n)]);
    opts.store.upsertChallenge(challengeFrom(CAROL, 21n, 2_000n));
    batch();
    frame();
    press(B);
    press(B);
    frame();
    expect(bannerText()).toBeNull();
    press(Y);
    frame();
    expect(sheetShown(), 'Y (chip still shown) opens the oldest dismissed request').toBe(true);
    // Accept on a session opens its editor and sends nothing.
    press(A);
    await flush();
    frame();
    expect(H.calls, 'Accept sends no reducer').toEqual([]);
    expect(
      byId('tradepropose-overlay').getAttribute('data-session-id'),
      'Accept answered the dismissed request: its editor is open',
    ).toBe('11');
  }, 60_000);

  it('RT-M05: a second request arriving does not re-announce the first', async () => {
    await bootReady();
    seedPlayer(BOB, 'Bob', 8n);
    seedPlayer(CAROL, 'Carol', 9n);
    batch();
    opts.store.reconcileTradeSessionsFromView([sessionFrom(BOB, 11n, 1_000n)]);
    batch();
    frame(700);
    frame(700);
    const live = byId('a11y-live');
    expect(live.textContent).toBe(tf('notice.request.trade', { name: 'Bob' }));
    opts.store.upsertChallenge(challengeFrom(CAROL, 21n, 500n)); // older: sorts first
    batch();
    frame(700);
    frame(700);
    const line = tf('notice.request.challenge', { name: 'Carol' });
    expect(live.textContent).toBe(line);
    for (let i = 0; i < 3; i += 1) {
      batch();
      frame(700);
      frame(700);
    }
    expect(live.textContent, 'later batches re-announce nothing').toBe(line);
  }, 60_000);

  it('RT-M15: F8 dismiss does not relist the dismissed error', async () => {
    await bootReady();
    batch();
    raiseError('first problem');
    expect(isShown(byId('mr-error-overlay'))).toBe(true);
    press('F8');
    expect(isShown(byId('mr-error-overlay'))).toBe(false);
    raiseError('second problem');
    expect(byId('mr-error-overlay').textContent).toContain('second problem');
    expect(byId('mr-error-overlay').textContent).not.toContain('first problem');
  }, 60_000);

  it('RT-M41: a held walk key does not resume after the request sheet closes', async () => {
    await bootReady();
    seedPlayer(BOB, 'Bob', 8n);
    batch();
    opts.store.reconcileTradeSessionsFromView([sessionFrom(BOB, 11n, 1_000n)]);
    batch();
    frame();
    const pump = (): void => {
      for (let i = 0; i < 4; i += 1) {
        batch();
        frame(300);
      }
    };
    // The connection stub never answers an enqueueMove, and the sender holds a third Step while
    // two are unanswered. The control takes the press's Face and ONE Step, so a walk that
    // outlived the sheet has a Step it can still send on every pump below.
    down('KeyD');
    const n0 = H.sends.length;
    expect(n0, 'precondition: the press sent its Face').toBe(1);
    batch();
    frame(300);
    expect(H.sends.length, 'CONTROL: a held key keeps walking').toBe(n0 + 1);
    const n1 = H.sends.length;
    down(Y);
    pump();
    expect(sheetShown()).toBe(true);
    pump();
    expect(H.sends.length, 'no walk under the sheet').toBe(n1);
    press(B);
    pump();
    expect(H.sends.length, 'the held D does not resume after the sheet closes').toBe(n1);
    up('KeyD');
    up(Y);
  }, 60_000);

  it('RT-M55: the hint bar shows OK/Back while the request sheet is open', async () => {
    await bootReady();
    seedPlayer(BOB, 'Bob', 8n);
    batch();
    opts.store.reconcileTradeSessionsFromView([sessionFrom(BOB, 11n, 1_000n)]);
    batch();
    frame();
    press(Y);
    frame();
    const chips = [...document.querySelectorAll('#hint-bar [data-button]')].map((el) =>
      el.getAttribute('data-button'),
    );
    expect(chips).toEqual(['A', 'B', 'Start', 'Select']);
  }, 60_000);

  it('RT-DOUBLE: Y Enter, then Y Enter again before the server row changes, answers once', async () => {
    await bootReady();
    seedPlayer(BOB, 'Bob', 8n);
    batch();
    opts.store.reconcileTradeSessionsFromView([sessionFrom(BOB, 11n, 1_000n)]);
    batch();
    frame();
    // A trade Accept sends no reducer, so the double answer is the Decline (cancelTradeSession).
    press(Y);
    press('ArrowDown');
    press(A);
    await flush();
    frame();
    press(Y);
    frame();
    press('ArrowDown');
    press(A);
    await flush();
    // The second ArrowDown reaches the world (no notice is up), so it sends a Face and its keyup
    // the movement release: the movement channel, not an answer to the session.
    expect(
      H.calls.filter((c) => c.name !== 'releaseMove'),
      'one decline only',
    ).toEqual([{ name: 'cancelTradeSession', args: { sessionId: 11n } }]);
  }, 60_000);

  it('RT-DOUBLE-CH: same for a challenge decline then accept', async () => {
    await bootReady();
    seedPlayer(BOB, 'Bob', 8n);
    batch();
    opts.store.upsertChallenge(challengeFrom(BOB, 21n, 1_000n));
    batch();
    frame();
    press(Y);
    press('ArrowDown');
    press(A);
    await flush();
    frame();
    press(Y);
    press(A);
    await flush();
    expect(H.calls, 'decline then a contradictory accept').toHaveLength(1);
  }, 60_000);
});
