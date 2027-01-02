// Opening a world to friends, and closing it again. A world is played alone until its host opens
// it: only then does the gate listen beyond loopback, on the address the host chose, with the
// world's own certificate and its door (./worldDoor). The host itself stays on loopback.
//
// An opening goes in one order: the settings are checked with nothing started, a new password is
// kept as its salt and hash, the world is told the rule and answers that it holds it, and only
// then does anything listen. The choice is recorded before the world is told `password` and after
// it took `open`, so the record says `password` whenever the world might hold that rule. Closing
// ends the listener and every connection that came in through it; the host's own connection is
// another listener's.
//
// docs/DECISIONS.md "A world opened to friends has a door the gate keeps".
import { type NetworkInterfaceInfo, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import type { FriendsRequest, FriendsStatus } from '../../launcher/src/bridge';
import { messageOf, WorldRefusal } from './host';
import type { BeyondListener, Endpoint, HostGate } from './hostGate';
import { tokenIdentity } from './publish';
import { certificateFingerprint, ensureWorldCert } from './worldCert';
import {
  createDoor,
  type DoorOwner,
  type HashPassword,
  keepPassword,
  keptPassword,
  passwordRefusal,
} from './worldDoor';
import {
  changeRule,
  hostWorldOf,
  inTurn,
  newerRefusal,
  type PrepareDeps,
  publicKeyOf,
  recordAccess,
  ruleInForce,
  stateOf,
  type TokenDeps,
  type WorldPaths,
  withOwner,
} from './worlds';

export const CHOOSE_ACCESS = 'choose who may join first: Open or Password';

/** This computer's IPv4 addresses a friend could reach: not internal, each once, sorted. */
export function lanAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string[] {
  const found = Object.values(interfaces)
    .flatMap((list) => list ?? [])
    .filter(({ family, internal }) => family === 'IPv4' && !internal)
    .map(({ address }) => address);
  return [...new Set(found)].sort();
}

/** The invite of the world friends dial at `authority` (`host` or `host:port`). */
function inviteAt(authority: string, db: string, fingerprint: string | undefined): string {
  return JSON.stringify({
    uri: `wss://${authority}`,
    db,
    ...(fingerprint === undefined ? {} : { fingerprint }),
  });
}

/** The invite a friend pastes into the address form: where the world listens, its database and
 *  the fingerprint of its certificate. With no fingerprint the friend's client checks the
 *  certificate as a browser does. */
export function inviteText(
  address: string,
  port: number,
  db: string,
  fingerprint?: string,
): string {
  return inviteAt(`${address}:${port}`, db, fingerprint);
}

/** Whether a usable password record is kept for the world in `dir`. */
export function passwordKept(dir: string, tokens: TokenDeps): boolean {
  try {
    return keptPassword(dir, tokens) !== undefined;
  } catch {
    return false;
  }
}

/** Why `request` opens no world to friends, by what it alone says: no choice of who may join, or
 *  an address that is not one of `addresses`. It reads nothing but its arguments. */
export function requestRefusal(
  request: { readonly access: unknown; readonly address: string },
  addresses: readonly string[],
): string | undefined {
  const { access, address } = request;
  if (access !== 'open' && access !== 'password') return CHOOSE_ACCESS;
  if (!addresses.includes(address)) return "choose one of this computer's addresses to listen on";
  return undefined;
}

/** Why world `id` cannot be opened to friends with `request`, checked without a host; `undefined`
 *  when it can. In this order: `requestRefusal`; a world a later release recorded (./worlds
 *  `newerRefusal`), for which nothing is made; a certificate that cannot be made or used (it is
 *  made here when the world has none); under `password`, a password that cannot be used, or none
 *  given and none kept. With `given`, that certificate is served: the world's self-signed one is
 *  neither made nor read. */
export function openRefusal(
  paths: WorldPaths,
  id: string,
  request: FriendsRequest,
  { tokens, module }: Pick<PrepareDeps, 'tokens' | 'module'>,
  addresses: readonly string[],
  given = false,
): string | undefined {
  const { access, password } = request;
  const asked = requestRefusal(request, addresses);
  if (asked !== undefined) return asked;
  const newer = newerRefusal(paths, id, module);
  if (newer !== undefined) return newer;
  const dir = join(paths.worlds, id);
  if (!given) {
    try {
      ensureWorldCert(dir, tokens);
    } catch (error) {
      return `this world cannot be opened to friends: ${messageOf(error)}`;
    }
  }
  if (access !== 'password') return undefined;
  if (password !== undefined) return passwordRefusal(password);
  return passwordKept(dir, tokens) ? undefined : passwordRefusal('');
}

/** The settings of world `id` as its files hold them: `open` is null. */
export function friendsSettings(
  paths: WorldPaths,
  id: string,
  tokens: TokenDeps,
  addresses: readonly string[],
): FriendsStatus {
  return {
    access: stateOf(join(paths.worlds, id)).access ?? null,
    passwordSet: passwordKept(join(paths.worlds, id), tokens),
    addresses: [...addresses],
    open: null,
  };
}

interface ServedDeps {
  readonly paths: WorldPaths;
  readonly id: string;
  /** Where the world's host listens, and the gate in front of it. */
  readonly host: Endpoint;
  readonly gate: Pick<HostGate, 'listenBeyond'>;
  readonly prepare: PrepareDeps;
  readonly hash: HashPassword;
  /** 16 bytes no one could guess. */
  salt(): Uint8Array;
  /** A clock that never goes back. */
  nowMs(): number;
  /** The client bundle a browser joiner is served. */
  readonly page: { readonly dir: string; readonly files: readonly string[] };
  /** `lanAddresses()`. */
  addresses(): string[];
  /** A certificate and key given to serve in place of the world's self-signed one: the host's
   *  own, or with `worldKey` one a certificate authority issued over the world's own key. */
  readonly certificate?: {
    readonly certPem: string;
    readonly keyPem: string;
    readonly worldKey?: true;
  };
  /** The authority friends dial when it is not the address listened on, as a browser writes it
   *  (`host`, or `host:port`): a second name the listener answers to, and the invite's. */
  readonly dialled?: string;
}

/** A world played in a window of this shell. */
interface PlayedDeps {
  /** Settles once the world's own player has joined and been admitted, or will not be. An
   *  opening under `password` waits for it: that rule names the player. */
  readonly joined: Promise<void>;
  /** Whether the friends window is there: a world is open to friends only beside it. */
  beside(): boolean;
}

/** A world served with no player and no window: there is neither to wait for. */
interface UnplayedDeps {
  readonly joined?: undefined;
  readonly beside?: undefined;
}

export type FriendsDeps = ServedDeps & (PlayedDeps | UnplayedDeps);

export interface Friends {
  /** The world's settings, and where it is open while it is. */
  status(): FriendsStatus;
  /** Open the world to friends. Rejects with a `WorldRefusal` whose message is for the player,
   *  listening nowhere beyond loopback: while it is open or opening; without the friends window
   *  (`NO_FRIENDS_WINDOW`); for `openRefusal`'s reasons; under `password` when the world's own
   *  player did not join or while another player is connected (a rule change admits whoever is
   *  connected); when the world does not take the rule; when the listener cannot open; and when
   *  `close` was called or the friends window went meanwhile. A world served with no player and
   *  no window has neither to wait for: under `password` it admits the player on record, or
   *  nobody. */
  open(request: FriendsRequest): Promise<FriendsStatus>;
  /** Close the world to friends: end an opening in flight, close the listener and every
   *  connection that came in through it. Resolves once nothing listens beyond loopback. */
  close(): Promise<void>;
}

/** The door's owner calls for world `id`, each over an owner session of its own. An admission
 *  runs in the world's turn and names the rule in force then; given no identity, it and the
 *  ticket relay act for the identity the session's host just made, and resolve with its token. */
export function doorOwner(
  paths: WorldPaths,
  id: string,
  host: Endpoint,
  deps: PrepareDeps,
): DoorOwner {
  const dir = join(paths.worlds, id);
  return {
    admitted: (identity) =>
      withOwner(paths, id, host, deps, (session, db, token) =>
        session.holdsAdmission(db, token, identity),
      ),
    admit: (identity) =>
      inTurn(dir, () =>
        withOwner(paths, id, host, deps, async (session, db, token) => {
          const who = identity ?? session.minted.identity;
          await session.setAccess(db, token, ruleInForce(dir), [who]);
          return identity === undefined
            ? { identity: who, token: session.minted.token }
            : { identity };
        }),
      ),
    checkAccount: (identity, ticket) =>
      withOwner(paths, id, host, deps, async (session, db, token) => {
        const who = identity ?? session.minted.identity;
        const checked = await session.checkAccountFor(db, token, who, ticket);
        return identity === undefined ? { checked, token: session.minted.token } : { checked };
      }),
  };
}

/** The account service the client bundle signs a browser in at (`VITE_MR_WORLD_TICKET_ISSUER`),
 *  as the build checked it (build.mjs); `""`: the build names none. */
declare const __MR_WORLD_TICKET_ISSUER__: string | undefined;

/** That account service, read when a world is opened; `undefined` when the build names none, and
 *  where nothing defines the constant (a run that is not a build). */
function builtAccountService(): string | undefined {
  const named = typeof __MR_WORLD_TICKET_ISSUER__ === 'string' ? __MR_WORLD_TICKET_ISSUER__ : '';
  return named === '' ? undefined : named;
}

const CLOSED_MEANWHILE = 'the world was closed to friends while it was opening';
export const NO_FRIENDS_WINDOW =
  'this world is being played without its friends window; close the game and open it to friends from the list';

/** An opening in flight. `close` sets `ended` and settles `stopped`; `over` settles when the
 *  opening has finished. */
interface Opening {
  ended: boolean;
  readonly stopped: Promise<void>;
  readonly over: Promise<void>;
  stop(): void;
}

/** The opening and closing of one world that this shell is hosting. It has one door for as long
 *  as it lives, so what the door counted outlasts a close and a reopening. */
export function createFriends(deps: FriendsDeps): Friends {
  const { paths, id, host, prepare } = deps;
  const dir = join(paths.worlds, id);
  let opening: Opening | undefined;
  let listener: BeyondListener | undefined;
  let open: FriendsStatus['open'] = null;
  let closing: Promise<void> = Promise.resolve();

  const door = createDoor({
    rule: () => ruleInForce(dir),
    open: () => listener !== undefined,
    publicKeyPem: publicKeyOf(dir),
    password: () => keptPassword(dir, prepare.tokens),
    hash: deps.hash,
    nowMs: deps.nowMs,
    owner: doorOwner(paths, id, host, prepare),
  });

  const status = (): FriendsStatus => ({
    ...friendsSettings(paths, id, prepare.tokens, deps.addresses()),
    open,
  });

  const { joined, certificate: given } = deps;
  const beside = (): boolean => deps.beside === undefined || deps.beside();

  const opened = async (request: FriendsRequest, run: Opening): Promise<FriendsStatus> => {
    if (!beside()) throw new WorldRefusal(NO_FRIENDS_WINDOW);
    const refusal = openRefusal(paths, id, request, prepare, deps.addresses(), given !== undefined);
    if (refusal !== undefined) throw new WorldRefusal(refusal);
    const stillWanted = (): void => {
      if (run.ended || !beside()) throw new WorldRefusal(CLOSED_MEANWHILE);
    };
    const { access, address, password } = request;
    const { db, port } = hostWorldOf(dir);
    const own = given === undefined ? ensureWorldCert(dir, prepare.tokens) : undefined;
    const { certPem, keyPem } = given ?? (own as NonNullable<typeof own>);
    // A friend's shell knocks at a door only of a server it pinned, so under `password` the
    // invite pins whichever certificate is served; the host's own under `open` is checked as a
    // browser checks it. A certificate over the world's own key is pinned under both rules: the
    // pin holds through every renewal.
    const pinned = access === 'password' || given?.worldKey === true;
    const fingerprint = own?.fingerprint ?? (pinned ? certificateFingerprint(certPem) : undefined);
    const admit: string[] = [];
    if (access === 'password') {
      // A change to this rule admits every identity connected at that moment, so the world's own
      // player must be the only one: it is named, and anyone else must have left.
      if (joined !== undefined) {
        await Promise.race([joined.catch(() => undefined), run.stopped]);
        stillWanted();
      }
      const { player } = stateOf(join(paths.worlds, id));
      if (player === undefined && joined !== undefined) {
        throw new WorldRefusal("this world's own player has not joined yet; try again in a moment");
      }
      // The owner's own calls show as a connection for as long as each lasts, and the owner is
      // admitted whatever the rule: it is not a player who has yet to leave.
      const others = await withOwner(paths, id, host, prepare, async (session, name, token) => {
        const owner = tokenIdentity(token, publicKeyOf(dir));
        const live = await session.liveIdentities(name, token);
        return live.filter((identity) => identity !== player && identity !== owner);
      });
      if (others.length > 0) {
        throw new WorldRefusal('players are still leaving; try again in a moment');
      }
      if (player !== undefined) admit.push(player);
      stillWanted();
      if (password !== undefined) {
        await keepPassword(dir, password, {
          tokens: prepare.tokens,
          hash: deps.hash,
          salt: deps.salt,
        });
      }
    }
    // The record says `password` for as long as the world might hold that rule: from before the
    // world is told it until after the world was told `open`.
    if (access === 'password') await recordAccess(paths, id, access, prepare.files);
    stillWanted();
    await changeRule(paths, id, host, access, admit, prepare);
    stillWanted();
    if (access === 'open') await recordAccess(paths, id, access, prepare.files);
    stillWanted();
    const listened = `${address}:${port}`;
    const dialled = deps.dialled ?? listened;
    const accountService = builtAccountService();
    const made = await deps.gate.listenBeyond({
      address,
      port,
      names: dialled === listened ? [listened] : [listened, dialled],
      certPem,
      keyPem,
      page: deps.page,
      door,
      ...(accountService === undefined ? {} : { accountService }),
    });
    try {
      stillWanted();
      const shown = { address, invite: inviteAt(dialled, db, fingerprint) };
      const answer = { ...status(), open: shown };
      listener = made;
      open = shown;
      return answer;
    } catch (error) {
      // A listener that could not close in order has still destroyed what it held.
      await made.close().catch(() => undefined);
      throw error;
    }
  };

  return {
    status,
    open: (request) => {
      if (opening !== undefined || listener !== undefined) {
        return Promise.reject(new WorldRefusal('this world is already open to friends'));
      }
      let finished: () => void = () => undefined;
      let stop: () => void = () => undefined;
      const run: Opening = {
        ended: false,
        stopped: new Promise<void>((resolve) => {
          stop = resolve;
        }),
        over: new Promise<void>((resolve) => {
          finished = resolve;
        }),
        stop: () => {
          run.ended = true;
          stop();
        },
      };
      opening = run;
      return opened(request, run)
        .catch((error: unknown) => {
          throw error instanceof WorldRefusal ? error : new WorldRefusal(messageOf(error));
        })
        .finally(() => {
          opening = undefined;
          finished();
        });
    },
    close: () => {
      const run = opening;
      run?.stop();
      closing = closing.then(async () => {
        await run?.over;
        const was = listener;
        listener = undefined;
        open = null;
        // A listener that could not close in order has still destroyed what it held.
        await was?.close().catch(() => undefined);
      });
      return closing;
    },
  };
}
