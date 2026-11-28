// @vitest-environment happy-dom
/**
 * main.accountWiring.test.ts — the booted page's wiring of the account screens: the Name
 * section's repaint registered on the store, and the reconnect forgetting the privacy countdown
 * memo. Booted as main.exportTransport.test.ts boots: the real index.html body, the shared
 * main.* module mocks for the boot's I/O, a controllable rAF queue and the real store reached
 * through the captured connect() options.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { telemetryMock, wasmPkgStubMock, worldRendererMock } from '../test-util/mainBootHarness';
import type { Connection, ConnectionOptions } from './net/connection';
import type { StorePlayer } from './net/store';
import { formatTag } from './ui/playerTag';

// --- hoisted state shared with the mock factories --------------------------------------
const H = vi.hoisted(() => {
  const deleteAccount = vi.fn(() => Promise.resolve());
  const cancelAccountDeletion = vi.fn(() => Promise.resolve());
  // Never settles, as the SDK never settles a call issued on a link that drops.
  const requestDataExport = vi.fn(() => new Promise<void>(() => undefined));
  const liveHandle = { reducers: { deleteAccount, cancelAccountDeletion, requestDataExport } };
  return {
    identity: 'ab'.repeat(32),
    connectOpts: null as unknown,
    liveHandle,
    deleteAccount,
    cancelAccountDeletion,
    requestDataExport,
  };
});

vi.mock('../../client-wasm/pkg/client_wasm.js', () => wasmPkgStubMock());

vi.mock('./net/connection', () => {
  const stub = {
    conn: undefined,
    live: () => H.liveHandle,
    identity: () => H.identity,
    linkFrozen: () => false,
    worldScope: () => ({ own: null, zones: [], settled: false }),
    continueAnonymously: () => undefined,
    sessionState: () => 'hidden',
    startSignIn: () => undefined,
    reconnectNow: () => undefined,
  };
  return {
    connect: (opts: unknown) => {
      H.connectOpts = opts;
      return stub as unknown as Connection;
    },
  };
});

vi.mock('./observability/telemetry', async (importOriginal) =>
  telemetryMock(await importOriginal<typeof import('./observability/telemetry')>()),
);

vi.mock('./render/world', () => worldRendererMock());

// --- listener cleanup ----------------------------------------------------------------------
type AddListener = (
  type: string,
  handler: EventListenerOrEventListenerObject | null,
  options?: boolean | AddEventListenerOptions,
) => void;

interface Recorded {
  readonly target: EventTarget;
  readonly type: string;
  readonly handler: EventListenerOrEventListenerObject | null;
  readonly options?: boolean | AddEventListenerOptions;
}

function recordListeners(target: EventTarget, sink: Recorded[]): () => void {
  const hadOwn = Object.hasOwn(target, 'addEventListener');
  const ownDesc = Object.getOwnPropertyDescriptor(target, 'addEventListener');
  const original = target.addEventListener.bind(target) as unknown as AddListener;
  const patched: AddListener = (type, handler, options) => {
    sink.push({ target, type, handler, options });
    original(type, handler, options);
  };
  (target as unknown as { addEventListener: AddListener }).addEventListener = patched;
  return () => {
    if (hadOwn && ownDesc !== undefined) {
      Object.defineProperty(target, 'addEventListener', ownDesc);
    } else {
      delete (target as unknown as { addEventListener?: AddListener }).addEventListener;
    }
  };
}

// --- the real client/index.html body --------------------------------------------------------
function buildAppShellFromRealIndexHtml(): void {
  const htmlPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.html');
  const parsed = new DOMParser().parseFromString(readFileSync(htmlPath, 'utf8'), 'text/html');
  const bodyChildren = Array.from(parsed.body.children).filter((e) => e.tagName !== 'SCRIPT');
  expect(parsed.querySelectorAll('[id]').length, 'index.html must yield a body').toBeGreaterThan(5);
  document.body.replaceChildren(...bodyChildren.map((e) => document.adoptNode(e)));
  expect(document.getElementById('app'), 'index.html must ship <div id="app">').not.toBeNull();
}

// --- the controllable rAF queue ------------------------------------------------------------
let rafCallback: FrameRequestCallback | null = null;

function stubControllableRaf(): void {
  rafCallback = null;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
    rafCallback = cb;
    return 0;
  });
}

/** Run one frame at a stubbed `performance.now() === atMs`; throws when no frame is armed. */
function runFrame(atMs: number): void {
  const cb = rafCallback;
  if (cb === null) throw new Error('runFrame: no requestAnimationFrame callback is armed');
  rafCallback = null;
  const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(atMs);
  try {
    cb(atMs);
  } finally {
    nowSpy.mockRestore();
  }
  expect(rafCallback, 'the frame did not re-arm requestAnimationFrame').not.toBeNull();
}

// --- the real store ------------------------------------------------------------------------
interface StoreHandle {
  upsertPlayer(p: StorePlayer): void;
  flushBatch(): void;
}

let opts!: ConnectionOptions;

function storeOf(): StoreHandle {
  return (opts as unknown as { store: StoreHandle }).store;
}

/** The own player row, delivered as one applied batch. */
function deliverOwnPlayer(name: string, discriminator: number): void {
  const store = storeOf();
  store.upsertPlayer({
    identity: H.identity,
    entityId: 7n,
    name,
    online: true,
    discriminator,
    leadLevel: 0,
  });
  store.flushBatch();
}

// --- DOM helpers ---------------------------------------------------------------------------
function byId(id: string): HTMLElement {
  const found = document.getElementById(id);
  expect(found, `#${id} must exist in the live document`).not.toBeNull();
  return found as HTMLElement;
}

function shown(id: string): boolean {
  const el = document.getElementById(id);
  return el !== null && el.style.display !== 'none' && el.style.display !== '';
}

function press(code: string, target: EventTarget = window): void {
  for (const type of ['keydown', 'keyup']) {
    target.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true, cancelable: true }));
  }
}

const flushDeferredFocus = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function currentNameText(): string {
  const bdi = byId('rename-current').querySelector('bdi');
  expect(bdi, '#rename-current must hold the name in a <bdi>').not.toBeNull();
  return (bdi as HTMLElement).textContent ?? '';
}

/** Profile open on Account (C), then Down into the Privacy section, as a player walks it. */
function openPrivacySurface(): void {
  if (!shown('profile-overlay')) press('KeyC');
  const privacy = byId('privacy-overlay');
  for (let i = 0; i < 6 && !privacy.contains(document.activeElement); i += 1) {
    press('ArrowDown', document.activeElement ?? window);
  }
  expect(shown('privacy-overlay'), 'the Privacy section must be on screen').toBe(true);
  expect(privacy.contains(document.activeElement), 'focus must be in Privacy').toBe(true);
}

function exportBtn(): HTMLButtonElement {
  return byId('privacy-export-btn') as HTMLButtonElement;
}

// --- the suite -----------------------------------------------------------------------------
describe('main.ts account screens wiring', () => {
  let recorded: Recorded[] = [];
  let restoreWindowAdd: (() => void) | undefined;
  let restoreDocumentAdd: (() => void) | undefined;

  beforeEach(async () => {
    recorded = [];
    H.connectOpts = null;
    H.deleteAccount.mockClear();
    H.cancelAccountDeletion.mockClear();
    H.requestDataExport.mockClear();
    localStorage.clear();
    sessionStorage.clear();
    buildAppShellFromRealIndexHtml();
    stubControllableRaf();
    restoreWindowAdd = recordListeners(window, recorded);
    restoreDocumentAdd = recordListeners(document, recorded);

    vi.resetModules();
    await import('./main');
    opts = (await vi.waitFor(
      () => {
        const captured = H.connectOpts;
        if (captured === null) throw new Error('connect() has not been called by main() yet');
        return captured;
      },
      { timeout: 5_000, interval: 5 },
    )) as ConnectionOptions;
    opts.onReady(H.identity);
  });

  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    restoreDocumentAdd?.();
    restoreWindowAdd?.();
    restoreDocumentAdd = undefined;
    restoreWindowAdd = undefined;
    H.connectOpts = null;
    vi.unstubAllGlobals();
    rafCallback = null;
    localStorage.clear();
    sessionStorage.clear();
    document.body.replaceChildren();
  });

  // Proves a batch renaming the own row repaints the open Name section and keeps the draft.
  // kills: a boot that never registers the Name repaint on the store (X2)
  it('a rename batch repaints the open Name section and keeps the typed draft X2', async () => {
    runFrame(0);
    deliverOwnPlayer('Rowan', 12);
    press('KeyN');
    await flushDeferredFocus();
    expect(shown('profile-overlay'), 'N opens the Profile frame').toBe(true);
    expect(byId('rename-overlay').style.display, 'with its Name section shown').not.toBe('none');

    // Positive control: the section shows the row as it stands before the rename.
    expect(currentNameText()).toBe('Rowan');
    expect(byId('rename-tag').textContent).toBe(formatTag(12));

    const field = byId('rename-input') as HTMLInputElement;
    field.value = 'Half-typ';
    field.dispatchEvent(new Event('input', { bubbles: true }));

    deliverOwnPlayer('Marlow', 345);

    expect(currentNameText(), 'the batch repaints the current name').toBe('Marlow');
    expect(formatTag(345), 'the new tag is a real tag').not.toBeNull();
    expect(byId('rename-tag').textContent, 'and the tag').toBe(formatTag(345));
    expect(field.value, 'the draft stays as typed').toBe('Half-typ');
    expect(shown('profile-overlay'), 'and Profile stays open').toBe(true);
  });

  // Proves a reconnect releases an export lock a never-settling request holds.
  // kills: an onReconnect that keeps the privacy countdown memo, so no frame re-pumps the
  // model and the guest's export control stays locked for the life of the page (X6)
  it('a reconnect releases the export lock a dropped request holds X6', () => {
    runFrame(0);
    openPrivacySurface();
    expect(exportBtn().disabled, 'precondition: a guest may request an export').toBe(false);

    exportBtn().click();
    expect(H.requestDataExport, 'the export control sends the request').toHaveBeenCalledTimes(1);
    expect(exportBtn().disabled, 'the control locks while the request is pending').toBe(true);

    // Positive control: with the memo standing, frames hold the double-submit guard.
    runFrame(16);
    runFrame(32);
    expect(exportBtn().disabled, 'two frames leave the control locked').toBe(true);

    opts.onReconnect(H.identity);
    runFrame(48);
    expect(shown('privacy-overlay'), 'the reconnect closes the Profile frame').toBe(false);
    openPrivacySurface();

    expect(exportBtn().disabled, 'after the reconnect the export control is operable').toBe(false);
  });
});
