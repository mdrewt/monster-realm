// @vitest-environment happy-dom
/**
 * main.menuWiring.test.ts: the booted client installs the menu host with the locale it negotiated,
 * so a world gate's "moved to another client" time is written in the page's locale.
 *
 * Harness: main.worldAccount.test.ts's boot, unchanged (the REAL main.ts over the real
 * client/index.html shell, the recording connection, the shell document on the page global, the
 * world ticket issuer stubbed, vi.resetModules and a fresh import per boot, the recorded window /
 * document listeners detached in teardown).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clock,
  connectionRecordingMock,
  mountIndexHtmlShell,
  raf,
  stubRaf,
  telemetryMock,
  wasmPkgWalkingMock,
  worldRendererMock,
} from '../test-util/mainBootHarness';
import type { Connection, ConnectionOptions } from './net/connection';
import { SHELL_CONFIG_GLOBAL, type ShellDocument } from './net/shellDocument';

const H = vi.hoisted(() => ({
  identity: 'cd'.repeat(32),
  connectOpts: null as ConnectionOptions | null,
  sends: [] as unknown[],
  calls: [] as Array<{ name: string; args: unknown }>,
}));

vi.mock('../../client-wasm/pkg/client_wasm.js', () => wasmPkgWalkingMock({ interact: () => [] }));

vi.mock('./net/connection', () => {
  const recording = connectionRecordingMock(H);
  return {
    connect: (opts: ConnectionOptions): Connection =>
      ({
        ...(recording.connect(opts) as unknown as Record<string, unknown>),
        startSignIn: () => undefined,
        checkIn: () => undefined,
        join: () => undefined,
      }) as unknown as Connection,
  };
});

vi.mock('./observability/telemetry', async (importOriginal) =>
  telemetryMock(await importOriginal<typeof import('./observability/telemetry')>()),
);

vi.mock('./render/world', () => worldRendererMock());

const TICKET_ISSUER = 'https://auth.example.test';
const LOCAL_DOC: ShellDocument = {
  connection: {
    uri: 'ws://127.0.0.1:3000',
    db: 'world-a',
    kind: 'local',
    fingerprint: 'AbCd_-0123',
  },
};
const MOVED_AT_MS = 1_700_000_000_000;

/** The contracted format of a gate time for `locale`. */
const gateTime = (locale: string, ms: number): string =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));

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

function drainPendingWork(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** Boot a fresh main.ts toward the local world with the ticket issuer, the page at `url`. */
async function boot(url: string): Promise<ConnectionOptions> {
  (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = LOCAL_DOC;
  vi.stubEnv('VITE_MR_WORLD_TICKET_ISSUER', TICKET_ISSUER);
  clock.t = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock.t);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  recorded = [];
  window.history.replaceState(null, '', url);
  mountIndexHtmlShell();
  recordListeners(window);
  recordListeners(document);
  stubRaf();
  vi.resetModules();
  await import('./main');
  const opts = await vi.waitFor(
    () => {
      if (H.connectOpts === null) throw new Error('connect() not reached yet');
      return H.connectOpts;
    },
    { timeout: 5_000, interval: 5 },
  );
  expect(opts.world, 'precondition: the page built the world source').toBeDefined();
  await drainPendingWork();
  return opts;
}

/** The resolver main.ts resolves through: the same module registry as the last boot. */
function resolver(): Promise<typeof import('./ui/i18n/resolver')> {
  return import('./ui/i18n/resolver');
}

/** Report the character moved to another client, after the first snapshot. */
function reportMoved(opts: ConnectionOptions): void {
  opts.onReady(H.identity);
  const report = opts.onWorldGate;
  if (report === undefined) throw new Error('main() hands connect() no onWorldGate');
  report({ kind: 'moved', movedAtMs: MOVED_AT_MS });
}

const frameLine = (): string =>
  document.querySelector('#menu-overlay .mr-frame-feedback')?.textContent ?? '';

beforeEach(() => {
  H.connectOpts = null;
  H.sends = [];
  H.calls = [];
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL];
  vi.unstubAllEnvs();
  for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
  recorded = [];
  while (restorers.length > 0) restorers.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  raf.cb = null;
  window.history.replaceState(null, '', '/');
  sessionStorage.clear();
  localStorage.clear();
  document.body.replaceChildren();
});

describe('main.ts installs the menu host with the negotiated locale', () => {
  // KILLS: the menu host installed with a fixed 'en' locale instead of the negotiated one
  it('under ?locale=fr the moved gate writes its time in French', async () => {
    const opts = await boot('/?locale=fr');
    const { currentLocale, tf } = await resolver();
    expect(currentLocale(), 'precondition: the page negotiated fr').toBe('fr');
    const fr = gateTime('fr', MOVED_AT_MS);
    expect(fr, 'fixture: fr and en write the time differently').not.toBe(
      gateTime('en', MOVED_AT_MS),
    );
    reportMoved(opts);
    expect(frameLine()).toBe(tf('world.gate.moved.body', { time: fr }));
  });

  // Control: the default boot writes the time in its own locale, not in French.
  it('with no locale in the URL the moved gate writes its time in the negotiated locale', async () => {
    const opts = await boot('/');
    const { currentLocale, tf } = await resolver();
    const locale = currentLocale();
    expect(locale, 'precondition: the default boot is not fr').not.toBe('fr');
    reportMoved(opts);
    const own = gateTime(locale, MOVED_AT_MS);
    expect(own, 'fixture: the default locale writes the time unlike fr').not.toBe(
      gateTime('fr', MOVED_AT_MS),
    );
    expect(frameLine()).toBe(tf('world.gate.moved.body', { time: own }));
  });
});
