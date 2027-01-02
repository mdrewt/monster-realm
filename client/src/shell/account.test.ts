// @vitest-environment happy-dom
// shell/account — the account screens: the session terminal, Profile's open, its Name, Account and
// Privacy sections, the privacy sends, the frame loop's privacy step, the export download and the
// owner functions, reached through the module. Each test imports it afresh (vi.resetModules +
// dynamic imports) with every shell module it reads in the same registry, so the store, the
// identity, the connection, the views, the frame stack, the rings and the live region are the
// instances the module reads. Fakes enter only through `mountViews` (recording views) and
// `adoptConnection` (a link whose reducers record each call and settle on demand); spies sit on
// globals (`Date.now`, `URL.*`, the anchor's `click`, `console.error`), on the fresh live
// region's `announce` and, in the inertness test, on the fresh store's `onBatchApplied`; that test
// also wraps `addEventListener` on `window` and `document` and undoes the wrappers afterwards. The
// sign-in offer is set by the shell document and `vi.stubEnv` before the imports; the locale
// tests switch the fresh registry's resolver. The built client-wasm package answers the grace
// window.
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  type MockInstance,
  vi,
} from 'vitest';
import { SHELL_CONFIG_GLOBAL, type ShellDocument } from '../net/shellDocument';
import type { StoreAccount, StoreExportChunk, StorePlayer } from '../net/store';
import {
  buildClaimViewModel,
  CLAIM_INITIAL,
  type ClaimEvent,
  type ClaimViewModel,
  claimStep,
  type SignInOffer,
} from '../ui/claimModel';
import { assembleExportBundle } from '../ui/exportAssembly';
import type { PrivacyViewModel } from '../ui/privacyBanner';
import { privacyBannerLabel } from '../ui/privacyBanner';
import {
  type DeletionCountdown,
  deriveDeletionCountdown,
  type PrivacyEvent,
  SERVER_ALREADY_DELETED_MESSAGE,
} from '../ui/privacyModel';
import { buildRenameViewModel, type RenameViewModel } from '../ui/renameModel';
import type { ProfileSection } from '../ui/screens/profileScreen';
import {
  buildSessionViewModel,
  type SessionEvent,
  type SessionModelState,
  type SessionViewModel,
  sessionStep,
} from '../ui/sessionModel';
import type { ViewHandles } from './views';

type AccountModule = typeof import('./account');
type SessionModule = typeof import('./session');
type ConnLink = Parameters<SessionModule['adoptConnection']>[0];

const EXPORTS = [
  'SIGN_IN_OFFER',
  'applyClaim',
  'applyPrivacy',
  'applySession',
  'cancelArmedDecline',
  'downloadExportBundle',
  'dropExportAssembly',
  'forgetPrivacyCountdown',
  'noteWorldLink',
  'openProfile',
  'pumpPrivacyCountdown',
  'recomputeExportAssembly',
  'renderClaim',
  'repaintOwnName',
  'sessionModelState',
];

const ME = 'a1'.repeat(32);
const PEER = 'b2'.repeat(32);
/** The wall clock every test starts at (integral, as `Date.now` gives it). */
const T0 = 1_700_000_000_000;
const clock = { now: T0 };
/** A claim code as the connection reports it (64 lowercase hex). */
const CODE = 'c3'.repeat(32);
const NO_OFFER: SignInOffer = { kind: 'none' };

const ISSUER = 'https://auth.example/realms/monster-realm/';
const PROVIDER_NAME = 'Gate ID';
const TEST_DOCUMENT: ShellDocument = {
  connection: { uri: 'wss://gate.example:4443/', db: 'realm-gate', kind: 'test' },
};

// --- recording views -----------------------------------------------------------------------

interface FakeClaim {
  readonly render: ReturnType<typeof vi.fn<(vm: ClaimViewModel) => void>>;
}
interface FakePrivacy {
  visible: boolean;
  readonly render: ReturnType<typeof vi.fn<(vm: PrivacyViewModel) => void>>;
}
interface FakeProfile {
  visible: boolean;
  readonly show: ReturnType<typeof vi.fn<(section: ProfileSection) => void>>;
  readonly hide: ReturnType<typeof vi.fn<() => void>>;
  readonly focusSection: ReturnType<typeof vi.fn<(section: ProfileSection) => void>>;
  readonly closeRow: ReturnType<typeof vi.fn<() => void>>;
  readonly applyRowOp: ReturnType<typeof vi.fn<(op: unknown) => void>>;
}
interface FakeRename {
  readonly render: ReturnType<typeof vi.fn<(vm: RenameViewModel) => void>>;
  readonly renderCurrentName: ReturnType<typeof vi.fn<(vm: RenameViewModel) => void>>;
}
interface FakeSession {
  readonly render: ReturnType<typeof vi.fn<(vm: SessionViewModel) => void>>;
}
interface Fakes {
  readonly claim: FakeClaim;
  readonly privacy: FakePrivacy;
  readonly profile: FakeProfile;
  readonly rename: FakeRename;
  readonly session: FakeSession;
}

function makeViews(): Fakes {
  const profile: FakeProfile = {
    visible: false,
    // `show` sets `visible`, or the open's closing sync pops the frame at once.
    show: vi.fn((_section: ProfileSection): void => {
      profile.visible = true;
    }),
    hide: vi.fn((): void => {
      profile.visible = false;
    }),
    focusSection: vi.fn(),
    closeRow: vi.fn(),
    applyRowOp: vi.fn(),
  };
  return {
    claim: { render: vi.fn() },
    privacy: { visible: false, render: vi.fn() },
    profile,
    rename: { render: vi.fn(), renderCurrentName: vi.fn() },
    session: { render: vi.fn() },
  };
}

// --- the fake connection ---------------------------------------------------------------------

type ReducerName =
  | 'deleteAccount'
  | 'cancelAccountDeletion'
  | 'requestDataExport'
  | 'unbindWorldAccount';
interface ReducerCall {
  readonly name: ReducerName;
  readonly args: unknown;
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
}

function makeLink() {
  const calls: ReducerCall[] = [];
  const reducer =
    (name: ReducerName) =>
    (args: unknown): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        calls.push({ name, args, resolve, reject });
      });
  const reducers = {
    deleteAccount: reducer('deleteAccount'),
    cancelAccountDeletion: reducer('cancelAccountDeletion'),
    requestDataExport: reducer('requestDataExport'),
  };
  const link = {
    join: vi.fn(),
    continueAnonymously: vi.fn(),
    reconnectNow: vi.fn(),
    linkFrozen: () => false,
    sessionState: () => 'hidden',
    live: () => ({ reducers }),
    // The connection's own method, not one of its reducers.
    unbindWorldAccount: (args?: unknown) => reducer('unbindWorldAccount')(args),
  };
  return { link, calls };
}

// --- the fresh registry ----------------------------------------------------------------------

interface Loaded {
  readonly acc: AccountModule;
  readonly session: SessionModule;
  readonly views: typeof import('./views');
  readonly feedback: typeof import('./feedback');
  readonly frames: typeof import('./frames');
  readonly config: typeof import('./config');
  readonly claimCodeModule: typeof import('../net/claimCode');
  readonly i18n: typeof import('../ui/i18n/resolver');
  readonly sessionModel: typeof import('../ui/sessionModel');
  readonly fakes: Fakes;
  readonly calls: ReducerCall[];
  readonly announce: MockInstance<(message: string, nowMs: number) => void>;
}

async function fresh(opts: { readonly mountProfile?: boolean } = {}): Promise<Loaded> {
  vi.resetModules();
  await import('../../../client-wasm/pkg/client_wasm.js');
  const session = await import('./session');
  const views = await import('./views');
  const feedback = await import('./feedback');
  const frames = await import('./frames');
  const config = await import('./config');
  const claimCodeModule = await import('../net/claimCode');
  const i18n = await import('../ui/i18n/resolver');
  const sessionModel = await import('../ui/sessionModel');
  const acc = await import('./account');
  feedback.installHintHost({
    menuOnTop: () => frames.menuPlace() === 'top',
    repaintMenu: () => {},
  });
  const fakes = makeViews();
  views.mountViews({
    claimView: fakes.claim as unknown as ViewHandles['claimView'],
    privacyView: fakes.privacy as unknown as ViewHandles['privacyView'],
    renameView: fakes.rename as unknown as ViewHandles['renameView'],
    sessionView: fakes.session as unknown as ViewHandles['sessionView'],
    ...(opts.mountProfile === false
      ? {}
      : { profileView: fakes.profile as unknown as ViewHandles['profileView'] }),
  });
  const { link, calls } = makeLink();
  session.adoptConnection(link as unknown as ConnLink);
  const announce = vi.spyOn(feedback.liveRegion, 'announce');
  return {
    acc,
    session,
    views,
    feedback,
    frames,
    config,
    claimCodeModule,
    i18n,
    sessionModel,
    fakes,
    calls,
    announce,
  };
}

// --- fixtures --------------------------------------------------------------------------------

function player(identity: string, name: string, discriminator: number): StorePlayer {
  return { identity, entityId: 1n, name, online: true, discriminator, leadLevel: 0 };
}

function account(over: Partial<StoreAccount> = {}): StoreAccount {
  return {
    identity: ME,
    authIssuer: '',
    createdAtMs: 0n,
    lastLoginAtMs: 0n,
    status: 'Active',
    deletionRequestedAtMs: undefined,
    claimedFrom: undefined,
    claimedAtMs: undefined,
    terminalAtMs: undefined,
    ...over,
  };
}

/** The chunks of one export request: `count` of `total` (indices from 0), owned by `owner`. */
function chunks(
  requestId: bigint,
  count: number,
  total: number,
  owner: string = ME,
): StoreExportChunk[] {
  return Array.from({ length: count }, (_, i) => ({
    chunkId: requestId * 100n + BigInt(i),
    ownerIdentity: owner,
    requestId,
    tableName: 'player',
    chunkIndex: i,
    totalChunks: total,
    payloadJson: `{"artifact-sentinel":${i}}`,
    createdAtMs: 0n,
  }));
}

/** A countdown the model holds: Active (delete and export permitted). */
const ACTIVE: DeletionCountdown = deriveDeletionCountdown({
  status: 'Active',
  deletionRequestedAtMs: undefined,
  terminalAtMs: undefined,
  nowMs: 0n,
  graceMs: 0n,
});
/** A countdown in grace (cancel permitted). */
const GRACE: DeletionCountdown = deriveDeletionCountdown({
  status: 'PendingDeletion',
  deletionRequestedAtMs: 0n,
  terminalAtMs: undefined,
  nowMs: 1n,
  graceMs: 1_000n,
});

/** When the pumped account asked for deletion: a minute before T0. */
const REQUESTED_AT = BigInt(T0) - 60_000n;

/** The countdown the privacy step derives for `row` at `nowMs`. */
function countdownAt(m: Loaded, row: StoreAccount, nowMs: number): DeletionCountdown {
  return deriveDeletionCountdown({
    status: row.status,
    deletionRequestedAtMs: row.deletionRequestedAtMs,
    terminalAtMs: row.terminalAtMs,
    nowMs: BigInt(nowMs),
    graceMs: m.config.DELETION_GRACE_MS_DEFAULT,
  });
}

function lastClaimVm(m: Loaded): ClaimViewModel | undefined {
  return m.fakes.claim.render.mock.calls.at(-1)?.[0];
}
function lastPrivacyVm(m: Loaded): PrivacyViewModel | undefined {
  return m.fakes.privacy.render.mock.calls.at(-1)?.[0];
}
function callsOf(m: Loaded, name: ReducerName): ReducerCall[] {
  return m.calls.filter((c) => c.name === name);
}
function reducerErrors(m: Loaded): Array<{ source: string; message: string }> {
  return m.feedback.errorRing
    .snapshot()
    .map(({ source, message }) => ({ source, message }))
    .filter((r) => r.source === 'reducer');
}
/** Let the settled reducer promise's reactions run. */
function settle(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

beforeEach(() => {
  clock.now = T0;
  vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  document.body.replaceChildren();
});

describe('shell/account: the account screens, reached through the module', () => {
  // --- roster, types, inertness, fresh state ---------------------------------------------------

  it('exports exactly the fifteen contracted names, with the contracted types', async () => {
    expectTypeOf<AccountModule['noteWorldLink']>().toEqualTypeOf<(held: boolean) => void>();
    expectTypeOf<AccountModule['SIGN_IN_OFFER']>().toEqualTypeOf<SignInOffer>();
    expectTypeOf<AccountModule['sessionModelState']>().toEqualTypeOf<SessionModelState>();
    expectTypeOf<AccountModule['applySession']>().toEqualTypeOf<(event: SessionEvent) => void>();
    expectTypeOf<AccountModule['renderClaim']>().toEqualTypeOf<() => void>();
    expectTypeOf<AccountModule['applyClaim']>().toEqualTypeOf<(event: ClaimEvent) => void>();
    expectTypeOf<AccountModule['downloadExportBundle']>().toEqualTypeOf<() => void>();
    expectTypeOf<AccountModule['applyPrivacy']>().toEqualTypeOf<(event: PrivacyEvent) => void>();
    expectTypeOf<AccountModule['openProfile']>().toEqualTypeOf<(section: ProfileSection) => void>();
    expectTypeOf<AccountModule['recomputeExportAssembly']>().toEqualTypeOf<() => void>();
    expectTypeOf<AccountModule['repaintOwnName']>().toEqualTypeOf<() => void>();
    expectTypeOf<AccountModule['cancelArmedDecline']>().toEqualTypeOf<() => void>();
    expectTypeOf<AccountModule['dropExportAssembly']>().toEqualTypeOf<() => void>();
    expectTypeOf<AccountModule['forgetPrivacyCountdown']>().toEqualTypeOf<() => void>();
    expectTypeOf<AccountModule['pumpPrivacyCountdown']>().toEqualTypeOf<
      (paint: { readonly renderPrivacyCountdown: (label: string | null) => void }) => void
    >();
    const m = await fresh();
    expect(Object.keys(m.acc).sort()).toEqual(EXPORTS);
  });

  it('importing the module registers no store, window or document listener and writes nothing to the document', async () => {
    vi.resetModules();
    // Every module it may import loads first, so the import below evaluates the module's own scope.
    await import('../../../client-wasm/pkg/client_wasm.js');
    const session = await import('./session');
    await import('./config');
    await import('./feedback');
    await import('./views');
    await import('./inputState');
    await import('./screenContext');
    await import('./battleFrame');
    await import('./commandPort');
    await import('./frames');
    await import('../net/claimCode');
    await import('../platform/handoff');
    await import('../ui/claimModel');
    await import('../ui/sessionModel');
    await import('../ui/privacyModel');
    await import('../ui/privacyBanner');
    await import('../ui/exportAssembly');
    await import('../ui/renameModel');
    await import('../ui/statusModel');
    await import('../ui/screens/profileScreen');
    await import('../ui/i18n/resolver');
    const onBatch = vi.spyOn(session.store, 'onBatchApplied');
    document.body.innerHTML = '<p id="sentinel">x</p>';
    // One document serves the whole file and earlier tests already imported the module, so a write
    // its scope made then would already stand: strip <html>'s and <body>'s attributes (restored in
    // the finally) so this import's own write shows.
    const stripped: Array<readonly [Element, string, string]> = [];
    for (const el of [document.documentElement, document.body]) {
      for (const name of el.getAttributeNames()) {
        stripped.push([el, name, el.getAttribute(name) ?? '']);
        el.removeAttribute(name);
      }
    }
    const head = document.head.innerHTML;
    // The whole page, so an attribute on <html> or <body> counts as a write too.
    const page = document.documentElement.outerHTML;

    // Each wrapper is undone in the finally: a target that held its own addEventListener gets the
    // saved function assigned back, and one that inherited it has the wrapper deleted, so the
    // inherited method shows through again and no later test records through the wrapper.
    const seen: string[] = [];
    type Adder = { addEventListener: EventTarget['addEventListener'] };
    const undo: Array<() => void> = [];
    const targets: readonly EventTarget[] = [window, document];
    for (const target of targets) {
      const hadOwn = Object.getOwnPropertyDescriptor(target, 'addEventListener') !== undefined;
      const previous = target.addEventListener;
      (target as Adder).addEventListener = (
        type: string,
        handler: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ): void => {
        seen.push(type);
        previous.call(target, type, handler, options);
      };
      undo.push(() => {
        if (hadOwn) (target as Adder).addEventListener = previous;
        else delete (target as unknown as { addEventListener?: unknown }).addEventListener;
      });
    }
    try {
      const probe = (): void => undefined;
      window.addEventListener('mr-probe', probe);
      window.removeEventListener('mr-probe', probe);
      expect(seen, 'precondition: the listener observer sees a probe').toEqual(['mr-probe']);
      seen.length = 0;

      await import('./account');
      expect(seen).toEqual([]);
      expect(onBatch).not.toHaveBeenCalled();
      expect(document.body.innerHTML).toBe('<p id="sentinel">x</p>');
      expect(document.head.innerHTML).toBe(head);
      expect(document.documentElement.outerHTML).toBe(page);
    } finally {
      for (const u of undo) u();
      for (const [el, name, value] of stripped) el.setAttribute(name, value);
    }
  });

  it('a fresh module holds the initial session model', async () => {
    const m = await fresh();
    expect(m.acc.sessionModelState).toBe(m.sessionModel.SESSION_INITIAL);
  });

  it('applySession steps the session model and paints the session view from the new state', async () => {
    const m = await fresh();
    const next = sessionStep(m.sessionModel.SESSION_INITIAL, { kind: 'session-expired' }).next;
    m.acc.applySession({ kind: 'session-expired' });
    expect(m.acc.sessionModelState).toEqual(next);
    expect(m.fakes.session.render.mock.calls).toEqual([[buildSessionViewModel(next)]]);
  });

  // --- the sign-in offer -------------------------------------------------------------------------

  it('with no issuer the sign-in offer is none', async () => {
    expect(
      import.meta.env.VITE_MR_OIDC_ISSUER,
      'precondition: the issuer is unset',
    ).toBeUndefined();
    const m = await fresh();
    expect(m.acc.SIGN_IN_OFFER).toEqual({ kind: 'none' });
  });

  it('with an issuer and a provider name the sign-in offer names the provider', async () => {
    (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = TEST_DOCUMENT;
    vi.stubEnv('VITE_MR_OIDC_ISSUER', ISSUER);
    vi.stubEnv('VITE_MR_OIDC_PROVIDER_NAME', PROVIDER_NAME);
    const m = await fresh();
    expect(m.acc.SIGN_IN_OFFER).toEqual({ kind: 'provider', name: PROVIDER_NAME });
  });

  it('with an issuer and no provider name the sign-in offer names the issuer', async () => {
    expect(
      import.meta.env.VITE_MR_OIDC_PROVIDER_NAME,
      'precondition: the provider name is unset',
    ).toBeUndefined();
    (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = TEST_DOCUMENT;
    vi.stubEnv('VITE_MR_OIDC_ISSUER', ISSUER);
    const m = await fresh();
    expect(m.acc.SIGN_IN_OFFER).toEqual({ kind: 'provider', name: ISSUER });
  });

  // --- the claim prompt --------------------------------------------------------------------------

  // kills: a claim paint that ignores the build's sign-in offer, with the claim hidden (C7)
  it('renderClaim with the claim hidden paints the sign-in label of the build`s provider', async () => {
    (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = TEST_DOCUMENT;
    vi.stubEnv('VITE_MR_OIDC_ISSUER', ISSUER);
    vi.stubEnv('VITE_MR_OIDC_PROVIDER_NAME', PROVIDER_NAME);
    const m = await fresh();
    m.acc.renderClaim();
    const offer: SignInOffer = { kind: 'provider', name: PROVIDER_NAME };
    expect(m.fakes.claim.render.mock.calls).toEqual([[buildClaimViewModel(CLAIM_INITIAL, offer)]]);
    expect(lastClaimVm(m)?.signInLabel).toBe(
      m.i18n.tf('claim.signInWithProvider', { provider: PROVIDER_NAME }),
    );
    expect(m.fakes.profile.show, 'a hidden claim opens nothing').not.toHaveBeenCalled();
  });

  // kills: a claim paint that ignores the build's sign-in offer, with Profile open (C7)
  it('a claim event with Profile open paints the claim view with the provider`s sign-in label', async () => {
    (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = TEST_DOCUMENT;
    vi.stubEnv('VITE_MR_OIDC_ISSUER', ISSUER);
    vi.stubEnv('VITE_MR_OIDC_PROVIDER_NAME', PROVIDER_NAME);
    const m = await fresh();
    const offer: SignInOffer = { kind: 'provider', name: PROVIDER_NAME };
    m.acc.openProfile('account');
    expect(m.fakes.profile.visible, 'precondition: Profile shows').toBe(true);
    m.fakes.claim.render.mockClear();
    m.fakes.profile.show.mockClear();
    m.acc.applyClaim({ kind: 'claim-pending', code: CODE });
    const opened = claimStep(CLAIM_INITIAL, { kind: 'claim-ui-opened', nudgeAlreadySeen: false });
    const pending = claimStep(opened.next, { kind: 'claim-pending', code: CODE }).next;
    expect(m.fakes.claim.render.mock.calls).toEqual([[buildClaimViewModel(pending, offer)]]);
    expect(lastClaimVm(m)?.signInLabel).toBe(
      m.i18n.tf('claim.signInWithProvider', { provider: PROVIDER_NAME }),
    );
    expect(m.fakes.profile.show, 'an open Profile is not opened again').not.toHaveBeenCalled();
  });

  it('with no issuer a claim paint offers no sign-in label', async () => {
    const m = await fresh();
    m.acc.renderClaim();
    expect(m.fakes.claim.render.mock.calls).toEqual([
      [buildClaimViewModel(CLAIM_INITIAL, NO_OFFER)],
    ]);
    expect(lastClaimVm(m)?.signInLabel).toBeUndefined();
  });

  // kills: an auto-open that paints the claim view a second time after showProfile's paint (C6)
  it('a claim that wants the screen with Profile closed opens Profile on Account and paints the claim view once', async () => {
    const m = await fresh();
    m.acc.applyClaim({ kind: 'claim-pending', code: CODE });
    const pending = claimStep(CLAIM_INITIAL, { kind: 'claim-pending', code: CODE }).next;
    expect(m.fakes.profile.show.mock.calls).toEqual([['account']]);
    expect(m.fakes.claim.render.mock.calls).toEqual([[buildClaimViewModel(pending, NO_OFFER)]]);
  });

  // kills: an auto-open that runs while Profile's view is not mounted (C8)
  it('with no Profile view mounted a claim that wants the screen only paints the claim view', async () => {
    const m = await fresh({ mountProfile: false });
    m.acc.applyClaim({ kind: 'claim-pending', code: CODE });
    const pending = claimStep(CLAIM_INITIAL, { kind: 'claim-pending', code: CODE }).next;
    expect(m.fakes.claim.render.mock.calls).toEqual([[buildClaimViewModel(pending, NO_OFFER)]]);
    expect(m.fakes.privacy.render, 'no Profile build ran').not.toHaveBeenCalled();
    expect(m.fakes.rename.render, 'no Profile build ran').not.toHaveBeenCalled();
  });

  // --- Profile's open ----------------------------------------------------------------------------

  // kills: an open on Name that resets a claim in progress to the prompt (O1)
  it('an open on another section leaves a claim in progress as it is', async () => {
    const m = await fresh();
    m.acc.applyClaim({ kind: 'claim-pending', code: CODE });
    const pending = claimStep(CLAIM_INITIAL, { kind: 'claim-pending', code: CODE }).next;
    m.fakes.claim.render.mockClear();
    m.acc.openProfile('name');
    expect(m.fakes.claim.render.mock.calls).toEqual([[buildClaimViewModel(pending, NO_OFFER)]]);
    expect(lastClaimVm(m)?.body, 'not the prompt').not.toBe(
      buildClaimViewModel(
        claimStep(pending, { kind: 'claim-ui-opened', nudgeAlreadySeen: false }).next,
        NO_OFFER,
      ).body,
    );
    expect(m.fakes.profile.show.mock.calls.at(-1)).toEqual(['name']);
  });

  // kills: an open on Account that steps the claim model only from a hidden phase (O2)
  it('an open on Account puts a claim in progress on its prompt', async () => {
    const m = await fresh();
    m.acc.applyClaim({ kind: 'claim-pending', code: CODE });
    const pending = claimStep(CLAIM_INITIAL, { kind: 'claim-pending', code: CODE }).next;
    m.fakes.claim.render.mockClear();
    m.acc.openProfile('account');
    const prompt = claimStep(pending, { kind: 'claim-ui-opened', nudgeAlreadySeen: false }).next;
    expect(prompt.phase, 'fixture: the open steps to the prompt').toBe('prompt');
    expect(m.fakes.claim.render.mock.calls).toEqual([[buildClaimViewModel(prompt, NO_OFFER)]]);
  });

  // kills: a first open on Name that leaves a hidden claim hidden and never marks the nudge (O3)
  it('the first open of the session on Name puts the claim on its prompt, marks the nudge seen, and a second session reads it as seen', async () => {
    const m = await fresh();
    expect(
      m.claimCodeModule.claimCode.hasSeenFirstRunNudge(globalThis, m.config.URI, m.config.DB),
      'precondition: no nudge seen yet',
    ).toBe(false);
    m.acc.openProfile('name');
    const first = claimStep(CLAIM_INITIAL, { kind: 'claim-ui-opened', nudgeAlreadySeen: false });
    expect(m.fakes.claim.render.mock.calls).toEqual([[buildClaimViewModel(first.next, NO_OFFER)]]);
    expect(lastClaimVm(m)?.nudge, 'the first open shows the nudge').toBeDefined();
    expect(
      m.claimCodeModule.claimCode.hasSeenFirstRunNudge(globalThis, m.config.URI, m.config.DB),
    ).toBe(true);

    const again = await fresh();
    again.acc.openProfile('name');
    const second = claimStep(CLAIM_INITIAL, { kind: 'claim-ui-opened', nudgeAlreadySeen: true });
    expect(again.fakes.claim.render.mock.calls).toEqual([
      [buildClaimViewModel(second.next, NO_OFFER)],
    ]);
    expect(lastClaimVm(again)?.nudge, 'a second session shows no nudge').toBeUndefined();
  });

  // kills: an open on a shown frame that re-renders the Name section and loses the draft (O6)
  it('an open on a frame already open repaints the claim and privacy sections and not the Name section', async () => {
    const m = await fresh();
    m.acc.openProfile('name');
    expect(m.fakes.rename.render, 'precondition: the first open paints Name').toHaveBeenCalledTimes(
      1,
    );
    m.fakes.rename.render.mockClear();
    m.fakes.claim.render.mockClear();
    m.fakes.privacy.render.mockClear();
    m.acc.openProfile('privacy');
    expect(m.fakes.rename.render).not.toHaveBeenCalled();
    expect(m.fakes.claim.render).toHaveBeenCalledTimes(1);
    expect(m.fakes.privacy.render).toHaveBeenCalledTimes(1);
    expect(m.fakes.profile.show.mock.calls.at(-1)).toEqual(['privacy']);
  });

  // kills: an open that marks the first-run nudge seen on every open, stepped or not (X14)
  it('an open on Name with a claim in progress leaves the first-run nudge unseen', async () => {
    const m = await fresh();
    const seen = (): boolean =>
      m.claimCodeModule.claimCode.hasSeenFirstRunNudge(globalThis, m.config.URI, m.config.DB);
    m.acc.applyClaim({ kind: 'claim-pending', code: CODE });
    expect(seen(), 'precondition: the auto-open marks nothing').toBe(false);
    m.acc.openProfile('name');
    expect(seen()).toBe(false);
    m.acc.openProfile('account');
    expect(seen(), 'an open on Account marks it').toBe(true);
  });

  // --- the Name section --------------------------------------------------------------------------

  // kills: a repaint that skips the current name, renders the whole form, or drops the tag (N4, N2, N3)
  it('repaintOwnName with Profile shown repaints the current name and tag from the own row only', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertPlayer(player(PEER, 'Bystander', 7));
    m.session.store.upsertPlayer(player(ME, 'Ash', 42));
    m.acc.openProfile('name');
    m.fakes.rename.render.mockClear();
    m.fakes.rename.renderCurrentName.mockClear();
    m.acc.repaintOwnName();
    const expected = buildRenameViewModel('Ash', 42, '');
    expect(expected.displayTag, 'fixture: the tag shows').not.toBeNull();
    expect(m.fakes.rename.renderCurrentName.mock.calls).toEqual([[expected]]);
    expect(m.fakes.rename.render, 'the draft survives').not.toHaveBeenCalled();
  });

  it('repaintOwnName with no own row repaints no name and no tag', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertPlayer(player(PEER, 'Bystander', 7));
    m.acc.openProfile('name');
    m.fakes.rename.renderCurrentName.mockClear();
    m.acc.repaintOwnName();
    expect(m.fakes.rename.renderCurrentName.mock.calls).toEqual([
      [buildRenameViewModel('', 0, '')],
    ]);
  });

  // kills: a repaint that paints while Profile is hidden (N1)
  it('repaintOwnName with Profile hidden paints nothing', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertPlayer(player(ME, 'Ash', 42));
    m.acc.repaintOwnName();
    expect(m.fakes.rename.renderCurrentName).not.toHaveBeenCalled();
  });

  // --- the owner function cancelArmedDecline -----------------------------------------------------

  // kills: a dismiss that leaves the decline armed, paints nothing, or paints through Profile's open (D4, D6)
  it('cancelArmedDecline with a decline armed disarms it and paints the claim view directly', async () => {
    const m = await fresh();
    m.acc.openProfile('account');
    m.acc.applyClaim({ kind: 'decline-requested' });
    const prompt = claimStep(CLAIM_INITIAL, { kind: 'claim-ui-opened', nudgeAlreadySeen: false });
    const armed = claimStep(prompt.next, { kind: 'decline-requested' }).next;
    expect(lastClaimVm(m)?.confirmPrompt, 'precondition: the decline is armed').toBeDefined();
    m.fakes.profile.hide();
    m.fakes.claim.render.mockClear();
    m.fakes.profile.show.mockClear();
    m.acc.cancelArmedDecline();
    const disarmed = claimStep(armed, { kind: 'decline-cancelled' }).next;
    expect(m.fakes.claim.render.mock.calls).toEqual([[buildClaimViewModel(disarmed, NO_OFFER)]]);
    expect(lastClaimVm(m)?.confirmPrompt).toBeUndefined();
    expect(m.fakes.profile.show, 'never through Profile`s open').not.toHaveBeenCalled();
  });

  // kills: a dismiss that steps and paints with nothing armed (D1, D2)
  it('cancelArmedDecline with nothing armed paints nothing', async () => {
    const m = await fresh();
    m.acc.openProfile('account');
    m.fakes.claim.render.mockClear();
    m.acc.cancelArmedDecline();
    expect(m.fakes.claim.render).not.toHaveBeenCalled();
  });

  // --- the privacy sends -------------------------------------------------------------------------

  const SENDS = [
    {
      label: 'the confirmed delete',
      reducer: 'deleteAccount',
      where: 'delete-account',
      enabled: 'deleteEnabled',
      start: (acc: AccountModule): void => {
        acc.applyPrivacy({ kind: 'account-changed', countdown: ACTIVE });
        acc.applyPrivacy({ kind: 'delete-requested' });
        acc.applyPrivacy({ kind: 'delete-confirmed', hasLiveConnection: true });
      },
    },
    {
      label: 'the cancel',
      reducer: 'cancelAccountDeletion',
      where: 'cancel-account-deletion',
      enabled: 'cancelEnabled',
      start: (acc: AccountModule): void => {
        acc.applyPrivacy({ kind: 'account-changed', countdown: GRACE });
        acc.applyPrivacy({ kind: 'cancel-deletion-requested', hasLiveConnection: true });
      },
    },
    {
      label: 'the export request',
      reducer: 'requestDataExport',
      where: 'request-data-export',
      enabled: 'exportEnabled',
      start: (acc: AccountModule): void => {
        acc.applyPrivacy({ kind: 'export-requested', hasLiveConnection: true });
      },
    },
  ] as const;

  for (const send of SENDS) {
    // kills: an effect routed to another reducer (P2)
    it(`${send.label} calls ${send.reducer} once with no arguments`, async () => {
      const m = await fresh();
      send.start(m.acc);
      expect(m.calls.map((c) => [c.name, c.args])).toEqual([[send.reducer, {}]]);
      expect(lastPrivacyVm(m)?.[send.enabled], 'the control locks while it is in flight').toBe(
        false,
      );
    });

    // kills: a rejection that skips the error report or drops the reducer's prefix (P5, P7)
    it(`a rejected ${send.label} reports "${send.where}: <message>" to the error ring and the console`, async () => {
      const m = await fresh();
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      send.start(m.acc);
      const [call] = callsOf(m, send.reducer);
      call.reject({ name: 'SenderError', message: 'refused-sentinel' });
      await settle();
      const line = `${send.where}: refused-sentinel`;
      expect(reducerErrors(m)).toEqual([{ source: 'reducer', message: line }]);
      expect(errorSpy).toHaveBeenCalledWith('[status]', line);
    });

    // kills: a rejection the model never hears of (P6)
    it(`a rejected ${send.label} unlocks the control and shows the rejection`, async () => {
      const m = await fresh();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      send.start(m.acc);
      const [call] = callsOf(m, send.reducer);
      call.reject({ name: 'SenderError', message: 'refused-sentinel' });
      await settle();
      const vm = lastPrivacyVm(m);
      expect(vm?.[send.enabled]).toBe(true);
      expect(vm?.noticeKind).toBe('request-rejected');
      expect(vm?.noticeLabel).toBe(`${send.where}: refused-sentinel`);
    });
  }

  const UNBIND_LINE = 'unbind-world-account: refused-sentinel';
  /** The world holds this player and they have pressed the control and confirmed. */
  function confirmUnbind(m: Loaded): void {
    m.acc.noteWorldLink(true);
    m.acc.applyPrivacy({ kind: 'unbind-requested' });
    m.acc.applyPrivacy({ kind: 'unbind-confirmed', hasLiveConnection: true });
  }

  it('noteWorldLink repaints the section with the control shown while the world holds the player rb-195.1', async () => {
    const m = await fresh();
    m.acc.noteWorldLink(true);
    expect(lastPrivacyVm(m)?.unbindShown).toBe(true);
    m.acc.noteWorldLink(false);
    expect(lastPrivacyVm(m)?.unbindShown).toBe(false);
  });

  it('a confirmed unbind calls the connection once, and no other request goes out until it is answered rb-195.3', async () => {
    const m = await fresh();
    confirmUnbind(m);
    expect(m.calls.map((c) => [c.name, c.args])).toEqual([['unbindWorldAccount', undefined]]);
    expect(lastPrivacyVm(m)?.unbindEnabled, 'locked while it is in flight').toBe(false);
    confirmUnbind(m);
    m.acc.applyPrivacy({ kind: 'export-requested', hasLiveConnection: true });
    expect(m.calls, 'nothing beside it').toHaveLength(1);
    m.calls[0]?.resolve();
    await settle();
    m.acc.applyPrivacy({ kind: 'export-requested', hasLiveConnection: true });
    expect(callsOf(m, 'requestDataExport'), 'control: the answer frees the section').toHaveLength(
      1,
    );
  });

  it('a refused unbind shows the world`s reason in the notice, reports it once and can be asked again rb-195.4', async () => {
    const m = await fresh();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    confirmUnbind(m);
    m.calls[0]?.reject({ name: 'SenderError', message: 'refused-sentinel' });
    await settle();
    const vm = lastPrivacyVm(m);
    expect(vm?.noticeKind).toBe('request-rejected');
    expect(vm?.noticeLabel).toBe(UNBIND_LINE);
    expect(vm?.unbindEnabled).toBe(true);
    expect(reducerErrors(m)).toEqual([{ source: 'reducer', message: UNBIND_LINE }]);
    confirmUnbind(m);
    expect(callsOf(m, 'unbindWorldAccount')).toHaveLength(2);
  });

  // kills: a rejected send reported under the download-blocked kind, landing as a world hint (X11)
  it('a rejected privacy send shows its line on the toast, not as a world hint', async () => {
    const m = await fresh();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.acc.applyPrivacy({ kind: 'export-requested', hasLiveConnection: true });
    const [call] = callsOf(m, 'requestDataExport');
    call.reject({ name: 'SenderError', message: 'refused-sentinel' });
    await settle();
    const line = 'request-data-export: refused-sentinel';
    expect(m.feedback.toastState).toEqual(expect.objectContaining({ kind: 'shown', text: line }));
    expect(m.feedback.worldHints.filter((h) => h.text === line)).toEqual([]);
  });

  // kills: a rejection the model never hears of, on the already-deleted cancel (P6)
  it('a cancel rejected as already deleted shows the permanently-deleted notice', async () => {
    const m = await fresh();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.acc.applyPrivacy({ kind: 'account-changed', countdown: GRACE });
    m.acc.applyPrivacy({ kind: 'cancel-deletion-requested', hasLiveConnection: true });
    const [call] = callsOf(m, 'cancelAccountDeletion');
    call.reject({ name: 'SenderError', message: SERVER_ALREADY_DELETED_MESSAGE });
    await settle();
    const vm = lastPrivacyVm(m);
    expect(vm?.noticeKind).toBe('permanently-deleted');
    expect(vm?.noticeLabel).toBe(m.i18n.t('privacy.notice.terminal'));
    expect(vm?.cancelEnabled).toBe(true);
  });

  // --- the privacy step ----------------------------------------------------------------------

  // kills: a step that skips the banner paint (K8)
  it('every pump paints the banner with the countdown`s label', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const row = account({ status: 'PendingDeletion', deletionRequestedAtMs: REQUESTED_AT });
    m.session.store.upsertAccount(row);
    const paint = { renderPrivacyCountdown: vi.fn<(label: string | null) => void>() };
    m.acc.pumpPrivacyCountdown(paint);
    clock.now = T0 + 1_000;
    m.acc.pumpPrivacyCountdown(paint);
    const first = privacyBannerLabel(countdownAt(m, row, T0));
    const second = privacyBannerLabel(countdownAt(m, row, T0 + 1_000));
    expect(first, 'fixture: the label ticks').not.toBe(second);
    expect(paint.renderPrivacyCountdown.mock.calls).toEqual([[first], [second]]);
  });

  // kills: a step that re-pumps the model on a pump with nothing changed (K5)
  it('a second pump in the same phase keeps a request in flight locked', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertAccount(
      account({ status: 'PendingDeletion', deletionRequestedAtMs: REQUESTED_AT }),
    );
    const paint = { renderPrivacyCountdown: vi.fn() };
    m.acc.pumpPrivacyCountdown(paint);
    m.acc.applyPrivacy({ kind: 'cancel-deletion-requested', hasLiveConnection: true });
    expect(callsOf(m, 'cancelAccountDeletion'), 'precondition: the cancel is sent').toHaveLength(1);
    clock.now = T0 + 500;
    m.acc.pumpPrivacyCountdown(paint);
    m.acc.applyPrivacy({ kind: 'cancel-deletion-requested', hasLiveConnection: true });
    expect(callsOf(m, 'cancelAccountDeletion'), 'the double-submit guard holds').toHaveLength(1);
  });

  // kills: a step whose change test ignores the phase, so grace to due leaves the lock up (K12)
  it('a pump that moves the countdown from grace to due re-pumps the model and clears the lock', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const row = account({ status: 'PendingDeletion', deletionRequestedAtMs: REQUESTED_AT });
    m.session.store.upsertAccount(row);
    const paint = { renderPrivacyCountdown: vi.fn<(label: string | null) => void>() };
    m.acc.pumpPrivacyCountdown(paint);
    expect(countdownAt(m, row, T0).phase, 'fixture: T0 is in grace').toBe('grace');
    m.acc.applyPrivacy({ kind: 'cancel-deletion-requested', hasLiveConnection: true });
    expect(lastPrivacyVm(m)?.cancelEnabled, 'precondition: the cancel is in flight').toBe(false);

    clock.now = Number(REQUESTED_AT + m.config.DELETION_GRACE_MS_DEFAULT) + 1;
    expect(countdownAt(m, row, clock.now).phase, 'fixture: past the deadline is due').toBe('due');
    m.acc.pumpPrivacyCountdown(paint);
    expect(paint.renderPrivacyCountdown.mock.calls.at(-1)).toEqual([
      m.i18n.t('privacy.countdown.due'),
    ]);
    expect(lastPrivacyVm(m)?.cancelEnabled).toBe(true);
    m.acc.applyPrivacy({ kind: 'cancel-deletion-requested', hasLiveConnection: true });
    expect(callsOf(m, 'cancelAccountDeletion')).toHaveLength(2);
  });

  // kills: a step that announces grace on a first pump, or never (K6, K7)
  it('the grace announcement fires once on an active to grace change', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertAccount(account());
    const paint = { renderPrivacyCountdown: vi.fn() };
    m.acc.pumpPrivacyCountdown(paint);
    expect(m.announce, 'an active account says nothing').not.toHaveBeenCalled();
    const row = account({ status: 'PendingDeletion', deletionRequestedAtMs: REQUESTED_AT });
    m.session.store.upsertAccount(row);
    m.acc.pumpPrivacyCountdown(paint);
    m.acc.pumpPrivacyCountdown(paint);
    const said = privacyBannerLabel(countdownAt(m, row, T0));
    expect(said, 'fixture: grace has a label').not.toBeNull();
    expect(m.announce.mock.calls.map((c) => c[0])).toEqual([said]);
  });

  // kills: a step that announces grace whenever it reads grace (K6)
  it('a first pump that reads grace announces nothing', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertAccount(
      account({ status: 'PendingDeletion', deletionRequestedAtMs: REQUESTED_AT }),
    );
    m.acc.pumpPrivacyCountdown({ renderPrivacyCountdown: vi.fn() });
    expect(m.announce).not.toHaveBeenCalled();
  });

  // kills: a render that never records the label it painted, or a step that never repaints (R2, K2)
  it('with Privacy shown a pump repaints the section only when its status label moves', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const row = account({ status: 'PendingDeletion', deletionRequestedAtMs: REQUESTED_AT });
    m.session.store.upsertAccount(row);
    m.fakes.privacy.visible = true;
    const paint = { renderPrivacyCountdown: vi.fn() };
    m.acc.pumpPrivacyCountdown(paint);
    m.fakes.privacy.render.mockClear();
    m.acc.pumpPrivacyCountdown(paint);
    expect(m.fakes.privacy.render, 'a still label costs no render').not.toHaveBeenCalled();
    clock.now = T0 + 1_000;
    m.acc.pumpPrivacyCountdown(paint);
    expect(m.fakes.privacy.render).toHaveBeenCalledTimes(1);
    expect(lastPrivacyVm(m)?.statusLabel).toBe(privacyBannerLabel(countdownAt(m, row, T0 + 1_000)));
  });

  // --- the resets ------------------------------------------------------------------------------

  it('forgetPrivacyCountdown makes the next pump re-pump the model, clearing a lock in flight', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertAccount(
      account({ status: 'PendingDeletion', deletionRequestedAtMs: REQUESTED_AT }),
    );
    const paint = { renderPrivacyCountdown: vi.fn() };
    m.acc.pumpPrivacyCountdown(paint);
    m.acc.applyPrivacy({ kind: 'cancel-deletion-requested', hasLiveConnection: true });
    m.acc.pumpPrivacyCountdown(paint);
    m.acc.applyPrivacy({ kind: 'cancel-deletion-requested', hasLiveConnection: true });
    expect(callsOf(m, 'cancelAccountDeletion'), 'precondition: the lock holds').toHaveLength(1);
    m.acc.forgetPrivacyCountdown();
    m.acc.pumpPrivacyCountdown(paint);
    expect(lastPrivacyVm(m)?.cancelEnabled).toBe(true);
    m.acc.applyPrivacy({ kind: 'cancel-deletion-requested', hasLiveConnection: true });
    expect(callsOf(m, 'cancelAccountDeletion')).toHaveLength(2);
  });

  it('dropExportAssembly makes the download save nothing and the next assembly stay silent', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:account-test');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    m.session.store.reconcileExportChunksFromView(chunks(42n, 2, 2));
    m.acc.recomputeExportAssembly();
    m.acc.downloadExportBundle();
    expect(create, 'precondition: a complete assembly downloads').toHaveBeenCalledTimes(1);

    m.acc.dropExportAssembly();
    m.acc.downloadExportBundle();
    expect(create, 'a dropped assembly saves nothing').toHaveBeenCalledTimes(1);

    const complete = m.i18n.tf('privacy.export.complete', { received: 2 });
    m.session.store.reconcileExportChunksFromView(chunks(43n, 2, 2));
    m.acc.recomputeExportAssembly();
    expect(m.announce.mock.calls.filter((c) => c[0] === complete)).toEqual([]);
    m.session.store.reconcileExportChunksFromView(chunks(44n, 2, 2));
    m.acc.recomputeExportAssembly();
    expect(m.announce.mock.calls.filter((c) => c[0] === complete)).toHaveLength(1);
  });

  // --- the export ------------------------------------------------------------------------------

  it('with no assembly computed the download saves nothing', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:account-test');
    m.session.store.reconcileExportChunksFromView(chunks(42n, 2, 2));
    m.acc.downloadExportBundle();
    expect(create).not.toHaveBeenCalled();
  });

  it('with an incomplete assembly the download saves nothing', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:account-test');
    m.session.store.reconcileExportChunksFromView(chunks(42n, 1, 2));
    m.acc.recomputeExportAssembly();
    m.acc.downloadExportBundle();
    expect(create).not.toHaveBeenCalled();
  });

  // kills: a file named from a fixed request id, or written as another type (E8, E10)
  it('a complete assembly saves the artifact as application/json under the request`s file name', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const blobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      blobs.push(obj as Blob);
      return 'blob:account-test';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    const mine = chunks(42n, 2, 2);
    m.session.store.reconcileExportChunksFromView([...mine, ...chunks(9n, 1, 1, PEER)]);
    m.acc.recomputeExportAssembly();
    m.acc.downloadExportBundle();
    expect(names).toEqual(['mr-export-42-1700000000000.json']);
    expect(blobs).toHaveLength(1);
    expect(blobs[0].type).toBe('application/json');
    expect(await blobs[0].text()).toBe(assembleExportBundle(mine, ME).artifact);
  });

  // kills: a blocked save that never reports its line (E7)
  it('a blocked save reports the export-blocked line and never logs the artifact', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('object URLs are blocked by policy');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    m.session.store.reconcileExportChunksFromView(chunks(42n, 2, 2));
    m.acc.recomputeExportAssembly();
    expect(() => m.acc.downloadExportBundle()).not.toThrow();
    const line = m.i18n.t('chrome.status.exportBlocked');
    expect(reducerErrors(m)).toEqual([{ source: 'reducer', message: line }]);
    expect(errorSpy).toHaveBeenCalledWith('[data-export] download blocked');
    expect(errorSpy).toHaveBeenCalledWith('[status]', line);
    const leaked = errorSpy.mock.calls.flat().some((a) => String(a).includes('artifact-sentinel'));
    expect(leaked, 'no console line carries the artifact').toBe(false);
  });

  // kills: the export dropped once a save was tried, so a retry has nothing to save
  it('a data export whose save did not start is kept, and a second try saves the same file in full [rb-179.5]', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const blobs: Blob[] = [];
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
      blobs.push(obj as Blob);
      return 'blob:account-test';
    });
    create.mockImplementationOnce(() => {
      throw new Error('object URLs are blocked by policy');
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    const mine = chunks(42n, 2, 2);
    m.session.store.reconcileExportChunksFromView(mine);
    m.acc.recomputeExportAssembly();
    m.acc.downloadExportBundle();
    const line = m.i18n.t('chrome.status.exportBlocked');
    expect(reducerErrors(m), 'fixture: the first save was blocked').toEqual([
      { source: 'reducer', message: line },
    ]);
    expect(names, 'fixture: the first try saved no file').toEqual([]);

    m.acc.downloadExportBundle();
    expect(names, 'the second try saves the file').toEqual(['mr-export-42-1700000000000.json']);
    expect(blobs).toHaveLength(1);
    // Compared as a boolean: a failure must not print the export.
    const whole = (await blobs[0].text()) === assembleExportBundle(mine, ME).artifact;
    expect(whole, 'the saved file holds the whole export').toBe(true);
  });

  // kills: an announcement on the first assembly, on the same request again, or never (E2, E3, E5)
  it('a complete export is announced once per new request, never for the first assembly or the same request again', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const complete = m.i18n.tf('privacy.export.complete', { received: 2 });
    const said = (): unknown[] => m.announce.mock.calls.filter((c) => c[0] === complete);
    m.session.store.reconcileExportChunksFromView(chunks(42n, 2, 2));
    m.acc.recomputeExportAssembly();
    expect(said(), 'the first assembly since import stays silent').toEqual([]);
    m.acc.recomputeExportAssembly();
    expect(said(), 'the same complete request again stays silent').toEqual([]);
    m.session.store.reconcileExportChunksFromView(chunks(43n, 2, 2));
    m.acc.recomputeExportAssembly();
    expect(said(), 'a newer complete request is said once').toHaveLength(1);
  });

  it('an export that completes after an assembly with nothing in it is announced once', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const complete = m.i18n.tf('privacy.export.complete', { received: 2 });
    m.acc.recomputeExportAssembly();
    m.session.store.reconcileExportChunksFromView(chunks(42n, 2, 2));
    m.acc.recomputeExportAssembly();
    expect(m.announce.mock.calls.filter((c) => c[0] === complete)).toHaveLength(1);
  });

  // kills: a blocked download reported under the send-rejected kind, landing on the toast (X10)
  it('a blocked save shows its line as a download-blocked world hint, not on the toast', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('object URLs are blocked by policy');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.session.store.reconcileExportChunksFromView(chunks(42n, 2, 2));
    m.acc.recomputeExportAssembly();
    m.acc.downloadExportBundle();
    const line = m.i18n.t('chrome.status.exportBlocked');
    expect(m.feedback.worldHints).toEqual([{ kind: 'download-blocked', text: line }]);
    expect(m.feedback.toastState.kind, 'the toast stays down').toBe('none');
  });

  // kills: a blocked line resolved once at import, frozen in that locale (Z5b)
  it('a blocked save reports its line in the locale current at the report', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('object URLs are blocked by policy');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.session.store.reconcileExportChunksFromView(chunks(42n, 2, 2));
    m.acc.recomputeExportAssembly();
    const english = m.i18n.t('chrome.status.exportBlocked');
    const before = m.i18n.currentLocale();
    m.i18n.setLocale('fr');
    try {
      const french = m.i18n.t('chrome.status.exportBlocked');
      expect(french, 'fixture: the two locales differ').not.toBe(english);
      m.acc.downloadExportBundle();
      expect(reducerErrors(m)).toEqual([{ source: 'reducer', message: french }]);
    } finally {
      m.i18n.setLocale(before);
    }
  });

  // kills: an export-complete line resolved before the report, in another locale
  it('the export-complete announcement speaks the locale current at the announcement', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const english = m.i18n.tf('privacy.export.complete', { received: 2 });
    m.acc.recomputeExportAssembly();
    const before = m.i18n.currentLocale();
    m.i18n.setLocale('fr');
    try {
      const french = m.i18n.tf('privacy.export.complete', { received: 2 });
      expect(french, 'fixture: the two locales differ').not.toBe(english);
      m.session.store.reconcileExportChunksFromView(chunks(42n, 2, 2));
      m.acc.recomputeExportAssembly();
      expect(m.announce.mock.calls.map((c) => c[0])).toEqual([french]);
    } finally {
      m.i18n.setLocale(before);
    }
  });
});
