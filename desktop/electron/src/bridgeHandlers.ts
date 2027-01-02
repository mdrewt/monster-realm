// The checks behind the bridge's functions, in the shell's own process. Each handler is told
// whether its caller is the window it serves and trusts nothing else the page sent; what it does
// to the system (the browser, a save dialog, a new window) is handed in.

import { resolveConnectionConfig } from '../../../client/src/net/connectionConfig';
import { worldNameFor } from '../../../client/src/net/worldTicket';
import type {
  AccountTokenResult,
  FriendsRequest,
  FriendsResult,
  FriendsStatus,
  OpenWorldResult,
  SaveFileResult,
  ShellMessage,
  TelemetryResult,
  WorldSummary,
  WorldTicketResult,
} from '../../launcher/src/bridge';
import { worldEntryFromValue } from '../../launcher/src/worldEntry';
import {
  content_security_policy,
  external_open_allowed,
  pinned_document,
  private_document,
  saved_file_refusal,
} from './core';
import { CHOOSE_ACCESS } from './openToFriends';
import { isOwnUrl } from './origin';
import type { WorldTicketOutcome } from './steamTicket';
import { WORLD_ID, worldNameRefusal } from './worlds';

/**
 * Whether a call came from `win`'s own page: the window exists, the caller is its contents and
 * that contents' main frame, and the frame is at the app's address on `scheme`. A subframe,
 * another window, a closed window and a frame that left the scheme are all refused.
 */
export function senderIs(
  event: { readonly sender: unknown; readonly senderFrame: { readonly url: string } | null },
  win:
    | { isDestroyed(): boolean; readonly webContents: { readonly mainFrame: unknown } }
    | undefined,
  scheme: string,
): boolean {
  return (
    win !== undefined &&
    !win.isDestroyed() &&
    event.sender === win.webContents &&
    event.senderFrame !== null &&
    event.senderFrame === win.webContents.mainFrame &&
    isOwnUrl(event.senderFrame.url, scheme)
  );
}

/** `openExternal`: opens `url` only when `external_open_allowed` says so: it is on the shell's
 *  allow-list, and the last address was not opened too short a time ago, so a page cannot fill
 *  the player's browser with tabs. */
export function openExternalHandler(deps: {
  open(url: string): void;
  now(): number;
}): (trusted: boolean, url: unknown) => boolean {
  let lastOpened: number | undefined;
  return (trusted, url) => {
    if (!trusted || typeof url !== 'string') return false;
    const now = deps.now();
    const sinceLast = lastOpened === undefined ? undefined : now - lastOpened;
    if (!external_open_allowed(url, sinceLast)) return false;
    lastOpened = now;
    deps.open(url);
    return true;
  };
}

/** The own string member `key` of `value`, or `undefined`. */
function ownString(value: object, key: string): string | undefined {
  const member: unknown = Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
  return typeof member === 'string' ? member : undefined;
}

/**
 * `saveFile`: writes the file's text only to the path the player picks in a dialog that suggests
 * its name, after `saved_file_refusal` accepts the name, type and size. One save at a time. The
 * text is never logged.
 */
export function saveFileHandler(deps: {
  pickPath(suggestedName: string): Promise<string | undefined>;
  write(path: string, text: string): Promise<void>;
}): (trusted: boolean, file: unknown) => Promise<SaveFileResult> {
  let saving = false;
  return async (trusted, file) => {
    if (!trusted || saving || typeof file !== 'object' || file === null) return 'refused';
    const name = ownString(file, 'name');
    const mimeType = ownString(file, 'mimeType');
    const text = ownString(file, 'text');
    if (name === undefined || mimeType === undefined || text === undefined) return 'refused';
    const bytes = BigInt(Buffer.byteLength(text, 'utf8'));
    if (saved_file_refusal(name, mimeType, bytes) !== undefined) return 'refused';
    saving = true;
    try {
      const path = await deps.pickPath(name);
      if (path === undefined) return 'cancelled';
      await deps.write(path, text);
      return 'saved';
    } catch {
      return 'failed';
    } finally {
      saving = false;
    }
  };
}

/** What a game window is opened on: the document for the game page, the page's policy, the
 *  address the document names and, for an invite that carried a fingerprint, the pin its window
 *  is held to. `official` marks the official server the build names, and `certificate` is the
 *  fingerprint of the certificate of a world this shell hosts; nothing a page sent can set
 *  either. */
export interface OpenedAddress {
  readonly documentJson: string;
  readonly policy: string;
  readonly uri: string;
  readonly pin?: string;
  readonly official?: true;
  readonly certificate?: string;
}

/** What the door of a friend's world answered this shell's knock. */
export type DoorOutcome =
  | { readonly enter: true }
  | {
      readonly enter: false;
      readonly reason: string;
      /** Set when the door wants a password, or another one. */
      readonly password?: 'required' | 'wrong' | 'locked';
    };

/** The longest password `openWorld` hands on, in characters. */
const DOOR_PASSWORD_MAX_CHARS = 1024;
const SHELL_BUSY = 'the shell is busy';
const NO_TELEMETRY = 'this build sends no telemetry';
const WORLD_OPEN = 'a world is already open';

/**
 * `openWorld`: resolves the address again in this process, takes the world's origin for its
 * policy, and opens a document that `private_document` wrote, or `pinned_document` for an
 * address with a fingerprint, which is opened with that fingerprint as its `pin`. Any refusal
 * opens nothing and answers with its reason.
 *
 * An address with a fingerprint is a friend's world, which may have a door: `door` knocks first,
 * with `password` when the page sent a string of 1 to 1024 characters, and a door that does not
 * let the player in opens nothing and says why. One call waits on a door at a time, and the busy
 * check is made again once the door answered. For any other address nothing is awaited between
 * the busy check and the open.
 */
export function openWorldHandler(deps: {
  busy(): boolean;
  open(world: OpenedAddress): void;
  door?(world: OpenedAddress, db: string, password: string | undefined): Promise<DoorOutcome>;
}): (trusted: boolean, value: unknown, password?: unknown) => Promise<OpenWorldResult> {
  let knocking = false;
  return async (trusted, value, password) => {
    if (!trusted) return { ok: false, reason: 'refused' };
    if (knocking) return { ok: false, reason: SHELL_BUSY };
    if (deps.busy()) return { ok: false, reason: WORLD_OPEN };
    const resolved = worldEntryFromValue(value);
    if (!resolved.ok) return resolved;
    const { uri, db, fingerprint } = resolved.entry;
    let opened: OpenedAddress;
    try {
      const policy = content_security_policy(uri);
      opened =
        fingerprint === undefined
          ? { documentJson: private_document(uri, db), policy, uri }
          : { documentJson: pinned_document(uri, db, fingerprint), policy, uri, pin: fingerprint };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : 'refused' };
    }
    if (opened.pin !== undefined && deps.door !== undefined) {
      const given =
        typeof password === 'string' &&
        password.length >= 1 &&
        password.length <= DOOR_PASSWORD_MAX_CHARS
          ? password
          : undefined;
      knocking = true;
      try {
        const outcome = await deps.door(opened, db, given);
        if (!outcome.enter) {
          return {
            ok: false,
            reason: outcome.reason,
            ...(outcome.password === undefined ? {} : { password: outcome.password }),
          };
        }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : 'refused' };
      } finally {
        knocking = false;
      }
      if (deps.busy()) return { ok: false, reason: WORLD_OPEN };
    }
    deps.open(opened);
    return { ok: true };
  };
}

const NO_OFFICIAL = 'this build names no official server';

/**
 * The launcher's functions for the official server. The page sends no argument: the address is
 * the build's, read through `address()`, which answers `undefined` for a build that names none
 * and throws the reason for one the shell's rules refuse. Nothing is awaited between the busy
 * check and the open.
 */
export function officialHandlers(deps: {
  address(): OpenedAddress | undefined;
  busy(): boolean;
  open(world: OpenedAddress): void;
}): { offered(trusted: boolean): boolean; open(trusted: boolean): Promise<OpenWorldResult> } {
  return {
    offered: (trusted) => {
      if (!trusted) return false;
      try {
        return deps.address() !== undefined;
      } catch {
        return false;
      }
    },
    open: async (trusted) => {
      if (!trusted) return { ok: false, reason: 'refused' };
      if (deps.busy()) return { ok: false, reason: WORLD_OPEN };
      let address: OpenedAddress | undefined;
      try {
        address = deps.address();
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : 'refused' };
      }
      if (address === undefined) return { ok: false, reason: NO_OFFICIAL };
      deps.open(address);
      return { ok: true };
    },
  };
}

/**
 * `accountToken`: the player's account token, for the page of the window on the official server
 * and for no other caller. `official()` is asked before the token and again once it has been
 * answered, so a token that arrives after the window's world changed goes nowhere. Only the
 * answer's kind and, with it, the token cross to the page.
 */
export function accountTokenHandler(deps: {
  official(): boolean;
  token(): Promise<AccountTokenResult>;
}): (trusted: boolean) => Promise<AccountTokenResult> {
  return async (trusted) => {
    if (!trusted || !deps.official()) return { kind: 'none' };
    let answer: AccountTokenResult;
    try {
      answer = await deps.token();
    } catch {
      return { kind: 'unavailable' };
    }
    if (!deps.official()) return { kind: 'none' };
    return answer.kind === 'token' ? { kind: 'token', token: answer.token } : { kind: answer.kind };
  };
}

/**
 * The name a ticket for the world `opened` is asked under: the name of the server as this shell
 * authenticated it, which is the only name the world will take the ticket for. `undefined` when
 * nothing authenticated it, and then no ticket is asked for.
 *
 * - A window held to a pin: `spki:<pin>/<db>`, and never the address. The pin is all that vouches
 *   for a pinned server, so a ticket naming the address of an invite with another server's
 *   fingerprint could be passed on to the world that really is at that address.
 * - A world this shell hosts (`local`): `spki:<certificate>/<db>`, the name the shell told that
 *   world it has; none for a world with no certificate.
 * - Any other `private` world: what `worldNameFor` answers a browser, the address Chromium's own
 *   certificate check vouched for over `wss:`, and none over `ws:`.
 * - The official server: none.
 */
export function worldTicketName(opened: OpenedAddress): string | undefined {
  if (opened.official === true) return undefined;
  let target: ReturnType<typeof resolveConnectionConfig>;
  try {
    target = resolveConnectionConfig(JSON.parse(opened.documentJson), false);
  } catch {
    return undefined;
  }
  const { kind, uri, db } = target;
  if (opened.pin !== undefined) return kind === 'private' ? `spki:${opened.pin}/${db}` : undefined;
  return worldNameFor({
    kind,
    uri,
    db,
    fingerprint: kind === 'local' ? opened.certificate : undefined,
  });
}

/** How long a ticket request that gave no ticket is not repeated, when the service named no
 *  wait: a page that asks in a loop sends one request in that time. */
const TICKET_RETRY_MS = 2_000;

/**
 * `worldTicket`: a one-use ticket for the world the game window shows, for that window's page
 * and for no other caller. The page sends nothing: the name is `worldTicketName`'s for
 * `world()`, the object the window was opened on.
 *
 * A window with no name (the official server among them) is answered `none`, and for it nothing
 * is awaited, no token is asked for and no request is sent. Otherwise `ready` is awaited, then
 * the session's `token`, then `ticket`; `world()` is read again after each, and once it is
 * another object the answer is `none` and nothing further is asked. One answer is in flight per
 * window: every call made meanwhile for the same window gets that answer.
 *
 * A world needs the token for this one request, so once `token` has answered the session is told
 * to `release` it, unless the window open by then is the official server's, which keeps it fresh.
 *
 * A sign-in that gave no token is answered with its kind. A request that gave no ticket is
 * answered `unavailable` and held: until the wait the service named, or `TICKET_RETRY_MS`, has
 * passed (or the clock is set back to before it began), every call is answered `unavailable`
 * with nothing asked. A hold that ends later than a new one stays. A token the service did not
 * take is given to `forget` first.
 *
 * It never rejects, and only the answer's kind and, with it, the ticket cross to the page.
 */
export function worldTicketHandler(deps: {
  world(): OpenedAddress | undefined;
  /** Resolves once a ticket for `world` may be asked for (`namingReady`). */
  ready(world: OpenedAddress): Promise<void>;
  token(): Promise<AccountTokenResult>;
  /** Stop renewing the session's token: no window needs it kept fresh. */
  release(): void;
  forget(token: string): void;
  ticket(idToken: string, name: string): Promise<WorldTicketOutcome>;
  now(): number;
}): (trusted: boolean) => Promise<WorldTicketResult> {
  let flight:
    | { readonly world: OpenedAddress; readonly answer: Promise<WorldTicketResult> }
    | undefined;
  let hold: { readonly from: number; readonly ms: number } | undefined;
  const holding = (): boolean => {
    const now = deps.now();
    return hold !== undefined && now >= hold.from && now - hold.from < hold.ms;
  };

  async function ask(world: OpenedAddress, name: string): Promise<WorldTicketResult> {
    const changed = (): boolean => deps.world() !== world;
    await deps.ready(world);
    if (changed()) return { kind: 'none' };
    const signedIn = await deps.token();
    if (deps.world()?.official !== true) deps.release();
    if (changed()) return { kind: 'none' };
    if (signedIn.kind !== 'token') {
      const { kind } = signedIn;
      return kind === 'steam-not-running' || kind === 'refused'
        ? { kind }
        : { kind: 'unavailable' };
    }
    let outcome: WorldTicketOutcome;
    try {
      outcome = await deps.ticket(signedIn.token, name);
    } catch {
      outcome = { kind: 'unavailable' };
    }
    if (outcome.kind !== 'ticket') {
      // Whatever window is open now: the wait and the token are the account's.
      if (outcome.kind === 'token-refused') deps.forget(signedIn.token);
      const named = outcome.kind === 'unavailable' ? outcome.retryAfterMs : undefined;
      const next = { from: deps.now(), ms: named ?? TICKET_RETRY_MS };
      if (hold === undefined || !holding() || next.from + next.ms > hold.from + hold.ms) {
        hold = next;
      }
      return changed() ? { kind: 'none' } : { kind: 'unavailable' };
    }
    return changed() ? { kind: 'none' } : { kind: 'ticket', ticket: outcome.ticket };
  }

  return (trusted) => {
    const world = trusted ? deps.world() : undefined;
    const name = world === undefined ? undefined : worldTicketName(world);
    if (world === undefined || name === undefined) return Promise.resolve({ kind: 'none' });
    if (flight?.world === world) return flight.answer;
    if (holding()) return Promise.resolve({ kind: 'unavailable' });
    const mine = {
      world,
      answer: ask(world, name)
        .catch((): WorldTicketResult => ({ kind: 'unavailable' }))
        .finally(() => {
          if (flight === mine) flight = undefined;
        }),
    };
    flight = mine;
    return mine.answer;
  };
}

/**
 * The `ready` of `worldTicketHandler` in a shell that tells a world it hosts its name once the
 * window is open: a world asked before it knows the name refuses the ticket, and the ticket is
 * spent. `naming()` is the telling under way and the window it is for. For that window the wait
 * ends when the telling settles, however it went, or after `limitMs`; any other window does not
 * wait. It never rejects.
 */
export function namingReady(deps: {
  naming(): { readonly world: OpenedAddress; readonly settled: Promise<unknown> } | undefined;
  readonly limitMs: number;
}): (world: OpenedAddress) => Promise<void> {
  return (world) => {
    const naming = deps.naming();
    if (naming?.world !== world) return Promise.resolve();
    return new Promise((resolve) => {
      const limit = setTimeout(resolve, deps.limitMs);
      const done = (): void => {
        clearTimeout(limit);
        resolve();
      };
      naming.settled.then(done, done);
    });
  };
}

/**
 * What the shell has to tell the player, held for the launcher's page, which is often opened in
 * order to say it. A message is held until the page names it as closed, and is answered first in,
 * first out.
 */
export function launcherMessages(): {
  /** Hold that `what` happened, and `why`. */
  hold(what: string, why: string): void;
  /** Let go of the oldest message when `closed` is its id, then answer the oldest left, or `null`.
   *  A caller that is not trusted is answered `null` and lets go of nothing. */
  next(trusted: boolean, closed?: unknown): ShellMessage | null;
} {
  const held: ShellMessage[] = [];
  let id = 0;
  return {
    hold: (what, why) => {
      id += 1;
      held.push({ id, title: what.charAt(0).toUpperCase() + what.slice(1), text: why });
    },
    next: (trusted, closed) => {
      if (!trusted) return null;
      if (held[0]?.id === closed) held.shift();
      return held[0] ?? null;
    },
  };
}

/** What `worldsHandlers` needs to open the worlds this shell hosts to friends. */
export interface FriendsActions {
  /** The world being played now, when this shell hosts it from its list. */
  hosted(): { readonly id: string; readonly name: string } | undefined;
  /** The running world's status, or the settings on disk of one that is not running. */
  status(id: string): FriendsStatus;
  /** Why the settings cannot open `id` (./openToFriends `openRefusal`), or `undefined`. */
  refusal(id: string, request: FriendsRequest): string | undefined;
  /** Start world `id` for friends; resolves once it is being played. */
  start(id: string): Promise<void>;
  /** Open the world being played to friends; rejects with the reason. */
  open(request: FriendsRequest): Promise<FriendsStatus>;
  close(): Promise<void>;
  /** Put `text` on the clipboard. */
  copy(text: string): void;
  /** Whether the game's window covers the launcher: both are full screen. */
  launcherCovered(): boolean;
  /** Bring the launcher in front of the game's window, with the focus. */
  showLauncher(): void;
  /** Bring the game's window, when there is one, to the front with the focus. */
  showGame(): void;
}

/** The request a page sent, when it is one: `access` and `address`, and optionally `password`,
 *  and nothing else. A missing or unknown `access` is the host not having chosen. */
function friendsRequest(value: unknown): FriendsRequest | string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'refused';
  const { access, address, password } = value as Record<string, unknown>;
  if (access !== 'open' && access !== 'password') return CHOOSE_ACCESS;
  if (
    Object.keys(value).some((key) => !['access', 'address', 'password'].includes(key)) ||
    typeof address !== 'string' ||
    (password !== undefined && typeof password !== 'string')
  ) {
    return 'refused';
  }
  return { access, address, ...(password === undefined ? {} : { password }) };
}

/**
 * The launcher's functions for the worlds this shell hosts. A page is believed about nothing: a
 * world is named by its id and must be one `list()` holds, and a new world's name passes
 * `worldNameRefusal`. That the player was asked before a removal is the page's word. One create,
 * open, remove or opening to friends runs at a time.
 *
 * `friends` opens a listed, readable world to friends, and only on the host's own choice: a
 * request that names neither `open` nor `password` opens nothing. The settings are checked
 * (`friends.refusal`) before anything starts; a world that is not being played is started first.
 * Once the opening of a played world has settled, a launcher the game covers comes to the front, to
 * show the invite or the reason. Closing goes through whatever is in flight, and so does `showGame`.
 * Without `deps.friends` every call is refused.
 *
 * `telemetry` answers a listed, readable world's stored setting, and changes it first when the
 * page sent `true` or `false`: no other value is a setting. A change is the one action in flight
 * while it is recorded and is refused while another is, because an opening writes back the state
 * it read when it began; a world being open does not refuse it. Without `deps.telemetry` (a build
 * that names no endpoint) every call is refused.
 */
export function worldsHandlers(deps: {
  /** Whether a world is open or opening. */
  busy(): boolean;
  list(): WorldSummary[];
  /** Make a world named `name`; resolves with its id. */
  create(name: string): Promise<string>;
  /** Resolves once the world has opened; rejects with the reason to show. */
  open(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  readonly friends?: FriendsActions;
  readonly telemetry?: {
    /** Whether world `id` is recorded as sending telemetry. */
    read(id: string): boolean;
    record(id: string, on: boolean): Promise<void>;
  };
}): {
  list(trusted: boolean): WorldSummary[];
  create(trusted: boolean, name: unknown): Promise<OpenWorldResult>;
  open(trusted: boolean, id: unknown): Promise<OpenWorldResult>;
  remove(trusted: boolean, id: unknown): Promise<OpenWorldResult>;
  readonly friends: {
    hosted(trusted: boolean): { readonly id: string; readonly name: string } | null;
    status(trusted: boolean, id: unknown): FriendsResult;
    open(trusted: boolean, id: unknown, request: unknown): Promise<FriendsResult>;
    close(trusted: boolean): Promise<FriendsResult>;
    /** Put the open world's invite on the clipboard; false when none is open. */
    copyInvite(trusted: boolean): boolean;
    /** Bring the game's window to the front; nothing for a caller that is not trusted. */
    showGame(trusted: boolean): void;
  };
  telemetry(trusted: boolean, id: unknown, on?: unknown): Promise<TelemetryResult>;
  /** Whether a create, open, remove, opening to friends or change of a setting is in flight. */
  working(): boolean;
  /** Resolves when nothing is in flight. */
  idle(): Promise<void>;
} {
  let inFlight: Promise<void> | undefined;
  const refuse = (reason: string): { readonly ok: false; readonly reason: string } => ({
    ok: false,
    reason,
  });
  const done: OpenWorldResult = { ok: true };

  const listed = (id: unknown): WorldSummary | undefined => {
    if (typeof id !== 'string' || !WORLD_ID.test(id)) return undefined;
    try {
      return deps.list().find((world) => world.id === id);
    } catch {
      return undefined;
    }
  };

  /** Why no action may start now, or `undefined`. */
  const closed = (trusted: boolean): OpenWorldResult | undefined => {
    if (!trusted) return refuse('refused');
    if (inFlight !== undefined) return refuse(SHELL_BUSY);
    if (deps.busy()) return refuse(WORLD_OPEN);
    return undefined;
  };

  /** Run `work` as the one action in flight; a rejection is its reason. */
  const act = async <T extends OpenWorldResult | FriendsResult | TelemetryResult>(
    work: () => Promise<T>,
  ): Promise<T | { readonly ok: false; readonly reason: string }> => {
    let settle: () => void = () => undefined;
    inFlight = new Promise<void>((resolve) => {
      settle = resolve;
    });
    try {
      return await work();
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    } finally {
      inFlight = undefined;
      settle();
    }
  };

  return {
    list: (trusted) =>
      trusted
        ? deps
            .list()
            .map(({ id, name, lastPlayed, readable }) => ({ id, name, lastPlayed, readable }))
        : [],
    create: async (trusted, name) => {
      const no = closed(trusted);
      if (no !== undefined) return no;
      const refused = worldNameRefusal(name);
      if (refused !== undefined || typeof name !== 'string') return refuse(refused ?? 'refused');
      return act(async () => {
        await deps.open(await deps.create(name.trim()));
        return done;
      });
    },
    open: async (trusted, id) => {
      const no = closed(trusted);
      if (no !== undefined) return no;
      const world = listed(id);
      if (world === undefined) return refuse('no such world');
      if (!world.readable) return refuse("this world's files cannot be read");
      return act(async () => {
        await deps.open(world.id);
        return done;
      });
    },
    remove: async (trusted, id) => {
      const no = closed(trusted);
      if (no !== undefined) return no;
      const world = listed(id);
      if (world === undefined) return refuse('no such world');
      return act(async () => {
        await deps.remove(world.id);
        return done;
      });
    },
    friends: {
      hosted: (trusted) => (trusted ? (deps.friends?.hosted() ?? null) : null),
      status: (trusted, id) => {
        const { friends } = deps;
        if (!trusted || friends === undefined) return refuse('refused');
        const world = listed(id);
        if (world?.readable !== true) return refuse('no such world');
        try {
          return { ok: true, status: friends.status(world.id) };
        } catch (error) {
          return refuse(error instanceof Error ? error.message : String(error));
        }
      },
      open: async (trusted, id, value) => {
        const { friends } = deps;
        if (!trusted || friends === undefined) return refuse('refused');
        if (inFlight !== undefined) return refuse(SHELL_BUSY);
        const world = listed(id);
        if (world?.readable !== true) return refuse('no such world');
        const request = friendsRequest(value);
        if (typeof request === 'string') return refuse(request);
        const refusal = friends.refusal(world.id, request);
        if (refusal !== undefined) return refuse(refusal);
        const playing = friends.hosted()?.id === world.id;
        if (!playing && deps.busy()) return refuse(WORLD_OPEN);
        return act(async () => {
          if (!playing) await friends.start(world.id);
          try {
            return { ok: true, status: await friends.open(request) };
          } finally {
            if (friends.launcherCovered()) friends.showLauncher();
          }
        });
      },
      close: async (trusted) => {
        const { friends } = deps;
        const hosted = trusted ? friends?.hosted() : undefined;
        if (friends === undefined || hosted === undefined) return refuse('refused');
        try {
          await friends.close();
          return { ok: true, status: friends.status(hosted.id) };
        } catch (error) {
          return refuse(error instanceof Error ? error.message : String(error));
        }
      },
      copyInvite: (trusted) => {
        const { friends } = deps;
        const hosted = trusted ? friends?.hosted() : undefined;
        if (friends === undefined || hosted === undefined) return false;
        try {
          const invite = friends.status(hosted.id).open?.invite;
          if (invite === undefined) return false;
          friends.copy(invite);
          return true;
        } catch {
          return false;
        }
      },
      showGame: (trusted) => {
        if (trusted) deps.friends?.showGame();
      },
    },
    telemetry: async (trusted, id, on) => {
      const { telemetry } = deps;
      if (!trusted) return refuse('refused');
      if (telemetry === undefined) return refuse(NO_TELEMETRY);
      const world = listed(id);
      if (world?.readable !== true) return refuse('no such world');
      const stored = (): TelemetryResult => ({ ok: true, on: telemetry.read(world.id) });
      if (on === undefined) {
        try {
          return stored();
        } catch (error) {
          return refuse(error instanceof Error ? error.message : String(error));
        }
      }
      if (typeof on !== 'boolean') return refuse('refused');
      if (inFlight !== undefined) return refuse(SHELL_BUSY);
      return act(async () => {
        await telemetry.record(world.id, on);
        return stored();
      });
    },
    working: () => inFlight !== undefined,
    idle: () => inFlight ?? Promise.resolve(),
  };
}
