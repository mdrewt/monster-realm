// @vitest-environment happy-dom
// shell/bugReport — the F9 bug bundle: the no-PII store projection and the client-only download,
// reached through the module. Each test imports it afresh (vi.resetModules + dynamic imports) with
// every module it reads in the same registry, so the store, the identity, the two rings, the drawn
// map, the build stamp and the resolver are the instances the module reads. Fakes enter only
// through `adoptIdentity`, the store's own upserts, the rings' own pushes and the map's test zone
// setter; spies and property stubs sit on globals (`URL.createObjectURL` / `revokeObjectURL`, the
// anchor's `click` / `dispatchEvent` / `remove`, `document.createElement`, the body's
// `appendChild`, `Blob`, `Date.now`, `console.log` / `console.error`), each restored after the
// test. The inertness test also spies on the fresh store's `onBatchApplied` and
// wraps `addEventListener` on `window` and `document`, undoing the wrappers afterwards.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  StoreBattle,
  StoreInventory,
  StoreMonsterPub,
  StorePlayer,
  StoreProfile,
} from '../net/store';
import type { KeyStoreSnapshot } from '../ui/bugBundle';
import type { PlaytestEventPayload } from '../ui/eventRing';

type BugReportModule = typeof import('./bugReport');

const ME = 'a1'.repeat(32);
const PEER = 'b2'.repeat(32);
const OTHER = 'c3'.repeat(32);

/** The one clock reading the call takes; every later read answers LATER, so a second read shows. */
const NOW = 1_700_000_000_123;
const LATER = 1_700_000_000_130;

const EM_DASH = String.fromCharCode(0x2014);
/** The en catalog's `chrome.status.bugBundleBlocked`. */
const BLOCKED_EN = `bug bundle: download blocked ${EM_DASH} copy from console`;

/** Names seeded on rows the projection must never carry into the bundle. */
const OWN_NAME = 'Quillon Vantablack';
const PEER_NAME = 'Orsolya Fenwright';
const NICKNAME = 'Sir Bramblewick';

// Ids past 2^53, so a Number() round-trip shows as a wrong decimal string.
const OWN_EID = 9_007_199_254_740_993n;
const ONGOING_ID = 9_007_199_254_740_995n;
const FINISHED_ID = 9_007_199_254_740_999n;
const BYSTANDER_BATTLE_ID = 9_007_199_254_741_001n;

// --- the fresh registry ------------------------------------------------------------------------

interface Loaded {
  readonly br: BugReportModule;
  readonly session: typeof import('./session');
  readonly feedback: typeof import('./feedback');
  readonly movement: typeof import('./movement');
  readonly buildInfo: typeof import('../net/buildInfo');
  readonly bugBundle: typeof import('../ui/bugBundle');
  readonly i18n: typeof import('../ui/i18n/resolver');
  readonly rings: typeof import('../ui/eventRing');
}

async function fresh(): Promise<Loaded> {
  vi.resetModules();
  await import('../../../client-wasm/pkg/client_wasm.js');
  const session = await import('./session');
  const feedback = await import('./feedback');
  const movement = await import('./movement');
  const buildInfo = await import('../net/buildInfo');
  const bugBundle = await import('../ui/bugBundle');
  const i18n = await import('../ui/i18n/resolver');
  const rings = await import('../ui/eventRing');
  const br = await import('./bugReport');
  // The blocked line is a world hint: its painter asks the hint host whether the menu is on top.
  feedback.installHintHost({ menuOnTop: () => false, repaintMenu: () => {} });
  return { br, session, feedback, movement, buildInfo, bugBundle, i18n, rings };
}

// --- fixtures ----------------------------------------------------------------------------------

function player(identity: string, entityId: bigint, name: string): StorePlayer {
  return { identity, entityId, name, online: true, discriminator: 0, leadLevel: 0 };
}

function monster(monsterId: bigint, ownerIdentity: string): StoreMonsterPub {
  return {
    monsterId,
    ownerIdentity,
    speciesId: 1,
    nickname: NICKNAME,
    level: 5,
    xp: 0,
    currentHp: 20,
    statHp: 20,
    statAttack: 5,
    statDefense: 5,
    statSpeed: 5,
    statSpAttack: 5,
    statSpDefense: 5,
    partySlot: 0,
    tier: 1,
    essence: {} as StoreMonsterPub['essence'],
    trustTier: 'Neutral',
    qualityTimeTier: 0,
    nutritionPct: 0,
    lastCareAtMs: 0n,
  };
}

function battle(battleId: bigint, a: string, b: string, outcome: string): StoreBattle {
  return {
    battleId,
    playerIdentity: a,
    opponentIdentity: b,
    outcome,
    turnNumber: 1,
    sideA: { active: 0, team: [] },
    sideB: { active: 0, team: [] },
    partyMonsterIds: [],
    opponentMonsterIds: [],
    createdAtMs: 0n,
    weather: null,
  };
}

function profile(identity: string, name: string, rating: number, wins: number, losses: number) {
  const row: StoreProfile = { identity, name, rating, wins, losses };
  return row;
}

function stack(invId: bigint, ownerIdentity: string): StoreInventory {
  return { invId, ownerIdentity, itemId: 1, count: 1 };
}

/** The own identity `owner` with a bystander beside it in every table the projection reads:
 *  3 players, `owner`'s ongoing battle (side B) beside a later finished one and a bystanders'
 *  ongoing one, 2 own monsters of 3, 3 own stacks of 4, and both profiles. A non-empty `owner`
 *  also gets 2 monsters and 2 stacks keyed on the empty identity beside it. */
function seedStore(m: Loaded, owner: string): void {
  const s = m.session.store;
  s.upsertPlayer(player(owner, OWN_EID, OWN_NAME));
  s.upsertPlayer(player(PEER, 8n, PEER_NAME));
  s.upsertPlayer(player(OTHER, 9n, PEER_NAME));
  s.upsertBattle(battle(ONGOING_ID, PEER, owner, 'Ongoing'));
  s.upsertBattle(battle(FINISHED_ID, owner, PEER, 'PlayerWon'));
  s.upsertBattle(battle(BYSTANDER_BATTLE_ID, PEER, OTHER, 'Ongoing'));
  s.upsertMonster(monster(1n, owner));
  s.upsertMonster(monster(2n, owner));
  s.upsertMonster(monster(3n, PEER));
  // Rows keyed on the empty identity too, beside an adopted one: they are nobody's own.
  const unowned = owner === '' ? [] : [stack(5n, ''), stack(6n, '')];
  if (owner !== '') {
    s.upsertMonster(monster(4n, ''));
    s.upsertMonster(monster(5n, ''));
  }
  s.reconcileInventoryFromView([
    stack(1n, owner),
    stack(2n, owner),
    stack(3n, owner),
    stack(4n, PEER),
    ...unowned,
  ]);
  s.upsertProfile(profile(owner, OWN_NAME, 1234, 17, 4));
  s.upsertProfile(profile(PEER, PEER_NAME, 999, 2, 30));
  s.flushBatch();
}

/** Date.now answers NOW on its first read and LATER on every read after it. */
function stubClock(): void {
  let reads = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => {
    reads += 1;
    return reads === 1 ? NOW : LATER;
  });
}

// --- the download capture ----------------------------------------------------------------------

interface Click {
  readonly download: string;
  readonly href: string | null;
  readonly inBody: boolean;
  /** The anchor's attribute names, sorted. */
  readonly attrs: string[];
}
interface Watch {
  /** Every Blob handed to URL.createObjectURL, oldest first. */
  readonly blobs: Blob[];
  /** Every URL createObjectURL returned, oldest first. */
  readonly urls: string[];
  /** Every URL passed to URL.revokeObjectURL, oldest first. */
  readonly revoked: string[];
  /** Every click on an anchor, oldest first (the click itself is swallowed: no navigation). */
  readonly clicks: Click[];
  /** create / click / revoke, in the order they happened. */
  readonly order: string[];
}

const restorers: Array<() => void> = [];

function watchDownloads(createThrows = false): Watch {
  const watch: Watch = { blobs: [], urls: [], revoked: [], clicks: [], order: [] };
  const createOwn = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const revokeOwn = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: (blob: Blob): string => {
      watch.order.push('create');
      if (createThrows) throw new Error('createObjectURL refused');
      watch.blobs.push(blob);
      const url = `blob:mr-test-${watch.blobs.length}`;
      watch.urls.push(url);
      return url;
    },
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: (url: string): void => {
      watch.order.push('revoke');
      watch.revoked.push(url);
    },
  });
  const proto = HTMLAnchorElement.prototype as unknown as Record<string, unknown>;
  const clickOwn = Object.getOwnPropertyDescriptor(proto, 'click');
  const dispatchOwn = Object.getOwnPropertyDescriptor(proto, 'dispatchEvent');
  const protoDispatch = HTMLAnchorElement.prototype.dispatchEvent;
  const record = (a: HTMLAnchorElement): void => {
    watch.order.push('click');
    watch.clicks.push({
      download: a.getAttribute('download') ?? '',
      href: a.getAttribute('href'),
      inBody: a.parentNode === document.body,
      attrs: a.getAttributeNames().sort(),
    });
  };
  proto.click = function (this: HTMLAnchorElement): void {
    record(this);
  };
  proto.dispatchEvent = function (this: HTMLAnchorElement, event: Event): boolean {
    if (event.type === 'click') {
      record(this);
      return true;
    }
    return protoDispatch.call(this, event);
  };
  restorers.push(() => {
    if (createOwn !== undefined) Object.defineProperty(URL, 'createObjectURL', createOwn);
    else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
    if (revokeOwn !== undefined) Object.defineProperty(URL, 'revokeObjectURL', revokeOwn);
    else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
    if (clickOwn !== undefined) Object.defineProperty(proto, 'click', clickOwn);
    else delete proto.click;
    if (dispatchOwn !== undefined) Object.defineProperty(proto, 'dispatchEvent', dispatchOwn);
    else delete proto.dispatchEvent;
  });
  return watch;
}

/** Make `new Blob(...)` throw for the rest of the test. */
function refuseBlobs(): void {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'Blob');
  Object.defineProperty(globalThis, 'Blob', {
    configurable: true,
    writable: true,
    value: class {
      constructor() {
        throw new Error('Blob refused');
      }
    },
  });
  restorers.push(() => {
    if (own !== undefined) Object.defineProperty(globalThis, 'Blob', own);
    else delete (globalThis as unknown as { Blob?: unknown }).Blob;
  });
}

/** Replace `target[key]` with `value` for the rest of the test. */
function stubProperty(target: object, key: string, value: unknown): void {
  const own = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  restorers.push(() => {
    if (own !== undefined) Object.defineProperty(target, key, own);
    else Reflect.deleteProperty(target, key);
  });
}

/** A step of the download, past the object URL, that a test makes throw. */
type DownloadStep = 'createAnchor' | 'append' | 'click' | 'remove' | 'revoke';

/** Make `step` throw for the download's own anchor or URL for the rest of the test. Call it after
 *  `watchDownloads`: the click and the revoke are still recorded there before the throw. Returns
 *  the steps that threw, oldest first. */
function refuseStep(step: DownloadStep): readonly string[] {
  const thrown: string[] = [];
  const refuse = (): never => {
    thrown.push(step);
    throw new Error(`${step} refused (test)`);
  };
  switch (step) {
    case 'createAnchor': {
      const realCreate = document.createElement.bind(document);
      const create = (tag: string, options?: ElementCreationOptions): HTMLElement => {
        if (tag.toLowerCase() === 'a') refuse();
        return realCreate(tag, options);
      };
      stubProperty(document, 'createElement', create);
      break;
    }
    case 'append': {
      const realAppend = document.body.appendChild.bind(document.body);
      const append = (node: Node): Node => {
        if (node instanceof HTMLElement && node.tagName === 'A') refuse();
        return realAppend(node);
      };
      stubProperty(document.body, 'appendChild', append);
      break;
    }
    case 'click': {
      const prevClick = HTMLAnchorElement.prototype.click;
      const prevDispatch = HTMLAnchorElement.prototype.dispatchEvent;
      const click = function (this: HTMLAnchorElement): void {
        prevClick.call(this);
        refuse();
      };
      const dispatch = function (this: HTMLAnchorElement, event: Event): boolean {
        const handled = prevDispatch.call(this, event);
        if (event.type === 'click') refuse();
        return handled;
      };
      stubProperty(HTMLAnchorElement.prototype, 'click', click);
      stubProperty(HTMLAnchorElement.prototype, 'dispatchEvent', dispatch);
      break;
    }
    case 'remove': {
      const remove = (): void => {
        refuse();
      };
      stubProperty(HTMLAnchorElement.prototype, 'remove', remove);
      break;
    }
    case 'revoke': {
      const prevRevoke = URL.revokeObjectURL;
      const revoke = (url: string): void => {
        prevRevoke(url);
        refuse();
      };
      stubProperty(URL, 'revokeObjectURL', revoke);
      break;
    }
  }
  return thrown;
}

const textOf = async (blob: Blob): Promise<string> => blob.text();
const bundleOf = async (blob: Blob): Promise<Record<string, unknown>> =>
  JSON.parse(await textOf(blob)) as Record<string, unknown>;

/** The console.log calls tagged '[bug-bundle]'. */
const bundleLogs = (): unknown[][] =>
  vi.mocked(console.log).mock.calls.filter((c) => c[0] === '[bug-bundle]');

/** The fallback ran exactly once on `saved`, the text the save was handed (the serialized bundle
 *  of this call): one console.log, the `[bug-bundle]` line carrying that text, and one blocked
 *  report, one error-ring row and one console.error. */
function expectFallbackOnce(m: Loaded, saved: string): void {
  const parsed = JSON.parse(saved) as Record<string, unknown>;
  expect(parsed.schema).toBe('mr-bug-bundle/1');
  expect(parsed.capturedAtMs).toBe(NOW);
  const logs = bundleLogs();
  expect(logs).toHaveLength(1);
  expect(logs[0]?.[1]).toBe(saved);
  expect(console.log, 'one log line, the bundle').toHaveBeenCalledTimes(1);
  expect(m.feedback.errorRing.snapshot()).toEqual([
    expect.objectContaining({ source: 'reducer', message: BLOCKED_EN }),
  ]);
  expect(console.error).toHaveBeenCalledWith('[status]', BLOCKED_EN);
  expect(console.error, 'one error line, the report').toHaveBeenCalledTimes(1);
}

/** The store projection for ME, as seeded by `seedStore(m, ME)` with the map on zone 1. */
const SEEDED_STORE: KeyStoreSnapshot = {
  playerCount: 3,
  ownEntityId: '9007199254740993',
  currentZoneId: 1,
  ongoingBattleId: '9007199254740995',
  ownRating: 1234,
  ownWins: 17,
  ownLosses: 4,
  ownMonsterCount: 2,
  inventoryCount: 3,
};

/** Let every zero-delay timer queued so far run. */
const macrotask = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  document.body.replaceChildren();
});

afterEach(() => {
  try {
    for (const r of restorers.splice(0).reverse()) r();
  } finally {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  }
});

describe('shell/bugReport: the F9 bug bundle, reached through the module', () => {
  // --- 1. the roster and inertness -------------------------------------------------------------

  it('exports exactly downloadBugBundle', async () => {
    // WRONG IMPL KILLED: projectKeyStore exported beside it; the function left unexported (main.ts
    // keeps its own copy); an extra runtime export.
    const m = await fresh();
    expect(Object.keys(m.br).sort()).toEqual(['downloadBugBundle']);
    expect(typeof m.br.downloadBugBundle).toBe('function');
  });

  it('importing the module registers no store, window or document listener and writes nothing to the document', async () => {
    // WRONG IMPL KILLED: a module-scope F9 keydown listener on window or document; a batch listener
    // on the store; a module-scope anchor or <a download> appended to the body; a title, head or
    // <html>/<body> attribute written at import (or from a timer the import queued).
    vi.resetModules();
    // Every module it imports loads first, so the import below evaluates the module's own scope.
    await import('../../../client-wasm/pkg/client_wasm.js');
    const session = await import('./session');
    await import('./feedback');
    await import('./movement');
    await import('../net/buildInfo');
    await import('../ui/bugBundle');
    await import('../ui/i18n/resolver');
    await import('../platform/handoff');
    await macrotask();
    const onBatch = vi.spyOn(session.store, 'onBatchApplied');
    const savedHead = document.head.innerHTML;
    document.head.innerHTML = '<meta name="sentinel">';
    document.body.innerHTML = '<p id="sentinel">x</p>';
    const stripped: Array<readonly [Element, string, string]> = [];
    for (const el of [document.documentElement, document.body]) {
      for (const name of el.getAttributeNames()) {
        stripped.push([el, name, el.getAttribute(name) ?? '']);
        el.removeAttribute(name);
      }
    }
    const head = document.head.innerHTML;
    const page = document.documentElement.outerHTML;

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

      const br = await import('./bugReport');
      await macrotask();
      expect(seen).toEqual([]);
      expect(onBatch).not.toHaveBeenCalled();
      expect(document.body.innerHTML).toBe('<p id="sentinel">x</p>');
      expect(document.head.innerHTML).toBe(head);
      expect(document.documentElement.outerHTML).toBe(page);
      // Control: the module loaded and is callable.
      expect(typeof br.downloadBugBundle).toBe('function');
    } finally {
      for (const u of undo) u();
      for (const [el, name, value] of stripped) el.setAttribute(name, value);
      document.head.innerHTML = savedHead;
    }
  });

  // --- 2. the download -------------------------------------------------------------------------

  it('one call saves exactly one application/json Blob through one clicked anchor named for the build and the one clock reading', async () => {
    // WRONG IMPL KILLED: two Blobs or two clicks per call; a text/plain Blob; a filename with its own
    // Date.now() (the body and the name disagree); a filename that ignores the build sha; a
    // hard-coded or cached capturedAtMs.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const watch = watchDownloads();
    stubClock();
    m.br.downloadBugBundle();
    expect(watch.blobs).toHaveLength(1);
    expect(watch.clicks).toHaveLength(1);
    const blob = watch.blobs[0] as Blob;
    expect(blob.type).toBe('application/json');
    expect(watch.clicks[0]?.download).toBe(
      m.bugBundle.bugBundleFilename(m.buildInfo.BUILD_INFO.sha, 1_700_000_000_123),
    );
    const bundle = await bundleOf(blob);
    expect(bundle.capturedAtMs).toBe(1_700_000_000_123);
    expect(bundleLogs(), 'a saved bundle is not logged').toEqual([]);
    expect(console.log).toHaveBeenCalledTimes(0);
    expect(console.error).toHaveBeenCalledTimes(0);
  });

  it('the saved text is exactly the serialized bundle, with nothing appended', async () => {
    // WRONG IMPL KILLED: a newline or other padding appended to the JSON; a pretty-printed body;
    // a Blob of some other text than the one the fallback would log.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.movement.setRawMapZoneForTest(1);
    seedStore(m, ME);
    m.feedback.eventRing.push(m.rings.makeZoneChange(0, 1));
    const events = m.feedback.eventRing.snapshot();
    const errors = m.feedback.errorRing.snapshot();
    const watch = watchDownloads();
    stubClock();
    m.br.downloadBugBundle();
    const text = await textOf(watch.blobs[0] as Blob);
    const expected = m.bugBundle.serializeBugBundle(
      m.bugBundle.buildBugBundle({
        build: m.buildInfo.BUILD_INFO,
        identity: ME,
        zoneId: 1,
        capturedAtMs: 1_700_000_000_123,
        events,
        errors,
        store: SEEDED_STORE,
      }),
    );
    expect(text).toBe(expected);
    expect(text.trimEnd(), 'no trailing whitespace or newline').toBe(text);
  });

  it('the bundle carries every event the ring holds, not a recent slice', async () => {
    // WRONG IMPL KILLED: a truncated ring (the newest N events only).
    const m = await fresh();
    for (let i = 0; i < 60; i += 1) m.feedback.eventRing.push(m.rings.makeZoneChange(i, i + 1));
    const events = m.feedback.eventRing.snapshot();
    expect(events, 'precondition: 60 events stand, below the ring cap of 256').toHaveLength(60);
    expect(m.rings.EVENT_RING_CAP).toBe(256);
    const watch = watchDownloads();
    stubClock();
    m.br.downloadBugBundle();
    const bundle = await bundleOf(watch.blobs[0] as Blob);
    expect(bundle.events).toHaveLength(60);
    expect(bundle.events).toEqual(events);
  });

  it('the anchor carries the object URL, sits in the body while clicked, leaves it afterwards, and that URL is revoked once after the click', async () => {
    // WRONG IMPL KILLED: an anchor never appended (Firefox ignores a detached click); an anchor left
    // in the body; a href other than the object URL; no revoke (a leaked Blob URL), a revoke of
    // another URL, a revoke before the click, or two revokes; an extra attribute (a target).
    const m = await fresh();
    const watch = watchDownloads();
    stubClock();
    m.br.downloadBugBundle();
    expect(watch.urls).toEqual(['blob:mr-test-1']);
    expect(watch.clicks).toEqual([
      {
        download: expect.any(String),
        href: 'blob:mr-test-1',
        inBody: true,
        attrs: ['download', 'href'],
      },
    ]);
    expect(document.body.querySelectorAll('a')).toHaveLength(0);
    expect(document.body.childNodes).toHaveLength(0);
    expect(watch.revoked).toEqual(['blob:mr-test-1']);
    expect(watch.order).toEqual(['create', 'click', 'revoke']);
  });

  // --- 3. the bundle body ----------------------------------------------------------------------

  it('the bundle carries the schema, the build stamp, the adopted identity, the drawn zone and both rings', async () => {
    // WRONG IMPL KILLED: identity or rawMap captured at import (before the adopt / the zone switch);
    // the config's ZONE_ID instead of the drawn map's zone; empty events or errors; a build stamp
    // of its own; a different schema tag.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.movement.setRawMapZoneForTest(1);
    m.feedback.eventRing.push(m.rings.makeZoneChange(0, 1));
    m.feedback.eventRing.push(m.rings.makeBattleStart('42', true));
    m.feedback.pushError('uncaught', 'probe failure');
    const events = m.feedback.eventRing.snapshot();
    const errors = m.feedback.errorRing.snapshot();
    expect(events, 'precondition: two events stand').toHaveLength(2);
    const watch = watchDownloads();
    stubClock();
    m.br.downloadBugBundle();
    const bundle = await bundleOf(watch.blobs[0] as Blob);
    expect(bundle.schema).toBe('mr-bug-bundle/1');
    expect(bundle.build).toEqual(m.buildInfo.BUILD_INFO);
    expect(bundle.identity).toBe(ME);
    expect(bundle.zoneId).toBe(1);
    expect(m.movement.rawMap.zone_id).toBe(1);
    expect(bundle.events).toEqual(events);
    expect(bundle.errors).toEqual(errors);
    expect(bundle.errors).toEqual([
      expect.objectContaining({ source: 'uncaught', message: 'probe failure' }),
    ]);
  });

  // --- 4. the store projection -----------------------------------------------------------------

  it('the store projection reads the own player, battle, profile, monsters and inventory as ids and counts', async () => {
    // WRONG IMPL KILLED: a bystander's profile or monsters (wrong owner); the latest battle of any
    // outcome instead of the ongoing one; a Number()-rounded entity or battle id; characterCount or
    // monsterCount (all rows) instead of the own counts; the config zone instead of the drawn one;
    // counts that add the rows keyed on the empty identity to the own ones.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.movement.setRawMapZoneForTest(1);
    seedStore(m, ME);
    const watch = watchDownloads();
    stubClock();
    m.br.downloadBugBundle();
    const bundle = await bundleOf(watch.blobs[0] as Blob);
    expect(bundle.store).toEqual(SEEDED_STORE);
  });

  it('with no identity the projection is the pre-join shape: no own ids, no profile, zero own counts', async () => {
    // WRONG IMPL KILLED: the identity guard dropped (rows keyed on '' would then read as own); a
    // playerCount forced to 0 before the join; undefined instead of null (the key vanishes).
    const m = await fresh();
    m.movement.setRawMapZoneForTest(1);
    // Rows keyed on the empty identity: only the guard keeps them out of the own fields.
    seedStore(m, '');
    expect(m.session.identity, 'precondition: no identity was adopted').toBe('');
    const watch = watchDownloads();
    stubClock();
    m.br.downloadBugBundle();
    const bundle = await bundleOf(watch.blobs[0] as Blob);
    expect(bundle.store).toEqual({
      playerCount: 3,
      ownEntityId: null,
      currentZoneId: 1,
      ongoingBattleId: null,
      ownRating: null,
      ownWins: null,
      ownLosses: null,
      ownMonsterCount: 0,
      inventoryCount: 0,
    });
  });

  it('no player, profile or monster name seeded in the store appears in the saved bundle', async () => {
    // WRONG IMPL KILLED: a projection that adds the own player's or profile's name, or spreads a
    // store row (name, nickname) into the bundle.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    seedStore(m, ME);
    const watch = watchDownloads();
    stubClock();
    m.br.downloadBugBundle();
    const text = await textOf(watch.blobs[0] as Blob);
    expect(text, 'control: the bundle names the identity').toContain(ME);
    for (const name of [OWN_NAME, PEER_NAME, NICKNAME]) expect(text).not.toContain(name);
  });

  // --- 5. the fallback -------------------------------------------------------------------------

  it('when the object URL is refused the call does not throw, clicks nothing, and logs the serialized bundle', async () => {
    // WRONG IMPL KILLED: the refusal escapes to the keydown handler; a silent no-op (nothing logged);
    // the bundle object logged where the serialized text existed; a log of some other bundle.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.movement.setRawMapZoneForTest(1);
    seedStore(m, ME);
    m.feedback.eventRing.push(m.rings.makeZoneChange(0, 1));
    const events = m.feedback.eventRing.snapshot();
    const errors = m.feedback.errorRing.snapshot();
    const watch = watchDownloads(true);
    stubClock();
    expect(() => m.br.downloadBugBundle()).not.toThrow();
    expect(watch.order).toEqual(['create']);
    expect(watch.clicks).toEqual([]);
    const logs = bundleLogs();
    expect(logs).toHaveLength(1);
    const logged = logs[0]?.[1];
    expect(typeof logged).toBe('string');
    const expected = m.bugBundle.serializeBugBundle(
      m.bugBundle.buildBugBundle({
        build: m.buildInfo.BUILD_INFO,
        identity: ME,
        zoneId: 1,
        capturedAtMs: 1_700_000_000_123,
        events,
        errors,
        store: SEEDED_STORE,
      }),
    );
    expect(logged).toBe(expected);
  });

  it('when the object URL is refused the blocked line is reported: the error ring and the console get the resolved text', async () => {
    // WRONG IMPL KILLED: no reportError (the ring misses the refusal); the thrown Error's message in
    // the ring instead of the catalog line; another catalog key; a source other than 'reducer'.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    watchDownloads(true);
    stubClock();
    m.br.downloadBugBundle();
    const text = m.i18n.t('chrome.status.bugBundleBlocked');
    expect(text).toBe(BLOCKED_EN);
    expect(m.feedback.errorRing.snapshot()).toEqual([
      expect.objectContaining({ source: 'reducer', message: BLOCKED_EN }),
    ]);
    expect(console.error).toHaveBeenCalledWith('[status]', BLOCKED_EN);
    expect(console.error, 'one error line, the report').toHaveBeenCalledTimes(1);
    expect(console.log, 'one log line, the bundle').toHaveBeenCalledTimes(1);
  });

  it('the blocked line is resolved in the current locale, not fixed at the en text', async () => {
    // WRONG IMPL KILLED: a hard-coded English line; the line resolved once at import (before the
    // locale is set).
    const m = await fresh();
    m.i18n.setLocale('fr');
    const fr = m.i18n.t('chrome.status.bugBundleBlocked');
    expect(fr, 'precondition: the fr line differs from the en one').not.toBe(BLOCKED_EN);
    watchDownloads(true);
    stubClock();
    m.br.downloadBugBundle();
    expect(m.feedback.errorRing.snapshot()).toEqual([
      expect.objectContaining({ source: 'reducer', message: fr }),
    ]);
  });

  it('when the Blob cannot be made the serialized bundle is logged and the blocked line reported, with no object URL and no click', async () => {
    // WRONG IMPL KILLED: the Blob built outside the try (the refusal escapes); the bundle object
    // logged though the text was already serialized; a fallback that skips the report.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const watch = watchDownloads();
    refuseBlobs();
    stubClock();
    expect(() => m.br.downloadBugBundle()).not.toThrow();
    expect(watch.order).toEqual([]);
    const logs = bundleLogs();
    expect(logs).toHaveLength(1);
    const logged = logs[0]?.[1];
    expect(typeof logged).toBe('string');
    const parsed = JSON.parse(logged as string) as Record<string, unknown>;
    expect(parsed.schema).toBe('mr-bug-bundle/1');
    expect(parsed.identity).toBe(ME);
    expect(parsed.capturedAtMs).toBe(1_700_000_000_123);
    expect(m.feedback.errorRing.snapshot()).toEqual([
      expect.objectContaining({ source: 'reducer', message: BLOCKED_EN }),
    ]);
  });

  it('when the bundle cannot be serialized the bundle object itself is logged and the blocked line reported', async () => {
    // WRONG IMPL KILLED: serialization outside the try (the fault escapes the keydown handler); an
    // empty string logged instead of the bundle; nothing logged.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    // An event whose toJSON throws makes the serializer throw (the ring copies the payload's own
    // properties, the hook included).
    const hostile = {
      kind: 'disconnect',
      toJSON: (): never => {
        throw new Error('unserializable');
      },
    } as unknown as PlaytestEventPayload;
    m.feedback.eventRing.push(hostile);
    const watch = watchDownloads();
    stubClock();
    expect(() => m.br.downloadBugBundle()).not.toThrow();
    expect(watch.order).toEqual([]);
    const logs = bundleLogs();
    expect(logs).toHaveLength(1);
    const logged = logs[0]?.[1] as Record<string, unknown>;
    expect(typeof logged).toBe('object');
    expect(logged.schema).toBe('mr-bug-bundle/1');
    expect(logged.identity).toBe(ME);
    expect(logged.capturedAtMs).toBe(1_700_000_000_123);
    expect(m.feedback.errorRing.snapshot()).toEqual([
      expect.objectContaining({ source: 'reducer', message: BLOCKED_EN }),
    ]);
  });

  // --- 6. a step that throws past the object URL ----------------------------------------------

  it('ST46.2 when the click on the anchor throws, the anchor leaves the body, its object URL is revoked once and the fallback runs once', async () => {
    // Proves F3's release on a blocked click: no stray anchor, no pinned URL, the bundle logged.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const watch = watchDownloads();
    const thrown = refuseStep('click');
    stubClock();
    expect(() => m.br.downloadBugBundle()).not.toThrow();
    expect(thrown, 'control: the click was reached and threw').toEqual(['click']);
    expect(watch.clicks).toHaveLength(1);
    expect(watch.urls).toHaveLength(1);
    expectFallbackOnce(m, await textOf(watch.blobs[0] as Blob));
    expect(document.body.childNodes).toHaveLength(0);
    expect(watch.revoked).toEqual([watch.urls[0]]);
  });

  it('ST46.2 when appending the anchor to the body throws, no anchor is in the body, the object URL is revoked once and the fallback runs once', async () => {
    // Proves F3's release on a refused append: the made URL is not left pinned.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const watch = watchDownloads();
    const thrown = refuseStep('append');
    stubClock();
    expect(() => m.br.downloadBugBundle()).not.toThrow();
    expect(thrown, 'control: the append was reached and threw').toEqual(['append']);
    expect(watch.clicks).toEqual([]);
    expect(watch.urls).toHaveLength(1);
    expectFallbackOnce(m, await textOf(watch.blobs[0] as Blob));
    expect(document.body.childNodes).toHaveLength(0);
    expect(watch.revoked).toEqual([watch.urls[0]]);
  });

  it('ST46.2 when the anchor cannot be created, the body stays empty, the object URL is revoked once and the fallback runs once', async () => {
    // Proves F3's release when no anchor exists yet: the made URL is still revoked.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const watch = watchDownloads();
    const thrown = refuseStep('createAnchor');
    stubClock();
    expect(() => m.br.downloadBugBundle()).not.toThrow();
    expect(thrown, 'control: the anchor creation was reached and threw').toEqual(['createAnchor']);
    expect(watch.clicks).toEqual([]);
    expect(watch.urls).toHaveLength(1);
    expectFallbackOnce(m, await textOf(watch.blobs[0] as Blob));
    expect(document.body.childNodes).toHaveLength(0);
    expect(watch.revoked).toEqual([watch.urls[0]]);
  });

  it('ST46 when revoking the object URL throws after a good click, the call does not throw, no anchor is left and the fallback runs once', async () => {
    // Proves a throwing release is still answered by the fallback, not passed to the caller.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const watch = watchDownloads();
    const thrown = refuseStep('revoke');
    stubClock();
    expect(() => m.br.downloadBugBundle()).not.toThrow();
    expect(thrown, 'control: the revoke was reached and threw').toEqual(['revoke']);
    expect(watch.clicks).toHaveLength(1);
    expect(document.body.childNodes).toHaveLength(0);
    expectFallbackOnce(m, await textOf(watch.blobs[0] as Blob));
  });

  it('ST46 when removing the anchor throws after a good click, the call does not throw and the fallback runs once', async () => {
    // Proves a throwing anchor removal is answered by the fallback, not passed to the caller.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const watch = watchDownloads();
    const thrown = refuseStep('remove');
    stubClock();
    expect(() => m.br.downloadBugBundle()).not.toThrow();
    expect(thrown, 'control: the removal was reached and threw').toEqual(['remove']);
    expect(watch.clicks).toHaveLength(1);
    expectFallbackOnce(m, await textOf(watch.blobs[0] as Blob));
  });

  it('ST46 when logging the blocked bundle throws, that error escapes after one console.log call', async () => {
    // Proves the fallback is attempted once: its own throw is passed on, not retried or reported.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const watch = watchDownloads(true);
    stubClock();
    const boom = new Error('console refused (test)');
    vi.mocked(console.log).mockImplementation((...args: unknown[]): void => {
      if (args[0] === '[bug-bundle]') throw boom;
    });
    let caught: unknown;
    try {
      m.br.downloadBugBundle();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(boom);
    expect(watch.order, 'control: the object URL was refused').toEqual(['create']);
    expect(console.log).toHaveBeenCalledTimes(1);
    const logs = bundleLogs();
    expect(logs).toHaveLength(1);
    expect(typeof logs[0]?.[1]).toBe('string');
    expect(m.feedback.errorRing.snapshot()).toEqual([]);
  });

  it('ST46 when the bundle cannot be serialized and logging it throws, that error escapes after one console.log call', async () => {
    // Proves the serialize fallback is attempted once: its own throw is passed on, not retried.
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const hostile = {
      kind: 'disconnect',
      toJSON: (): never => {
        throw new Error('unserializable');
      },
    } as unknown as PlaytestEventPayload;
    m.feedback.eventRing.push(hostile);
    const watch = watchDownloads();
    stubClock();
    const boom = new Error('console refused (test)');
    vi.mocked(console.log).mockImplementation((...args: unknown[]): void => {
      if (args[0] === '[bug-bundle]') throw boom;
    });
    let caught: unknown;
    try {
      m.br.downloadBugBundle();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(boom);
    expect(watch.order, 'control: nothing was saved').toEqual([]);
    expect(console.log).toHaveBeenCalledTimes(1);
    const logs = bundleLogs();
    expect(logs).toHaveLength(1);
    expect(typeof logs[0]?.[1]).toBe('object');
    expect(m.feedback.errorRing.snapshot()).toEqual([]);
  });
});
