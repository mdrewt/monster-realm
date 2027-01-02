// net/worldTicket.ts — how the client gets a single-player world or a friends server the
// one-use ticket that world checks an account with, and what it does with the world's answer.
//
// Everything this module reaches (the network, the address bar) is INJECTED, so every branch
// runs in node with no DOM. It never holds a connection: `connection.ts` wires `firstContact`
// to the `check_account` procedure, and `main.ts` builds the source.

import type { OidcClient } from './oidc';
import type { TargetKind } from './shellDocument';

/** What a ticket source answers. No variant carries a login token or a response body. */
export type TicketOutcome =
  | { readonly kind: 'ticket'; readonly ticket: string }
  /** The source holds no session: the player must sign in before a ticket can be had. */
  | { readonly kind: 'sign-in-needed' }
  /** The account service could not be reached, or gave no ticket. */
  | { readonly kind: 'unreachable' }
  /** The source gets no ticket for this world: the client sends the join one with no source
   *  sends. */
  | { readonly kind: 'none' }
  /** The source signs the player in by itself, and that sign-in did not complete. */
  | { readonly kind: 'failed' };

/** Where a ticket comes from. Both methods are total: neither rejects. */
export interface TicketSource {
  /** A one-use ticket for the world named `world`. */
  ticket(world: string): Promise<TicketOutcome>;
  /** Start the player's sign-in. True once the page is leaving for it. */
  signIn(): Promise<boolean>;
}

/** The target a world name is computed from: the resolved shell document's fields. */
export interface WorldTarget {
  readonly kind: TargetKind;
  readonly uri: string;
  readonly db: string;
  readonly fingerprint: string | undefined;
}

const TLS_SCHEME = 'wss:';
const PLAIN_SCHEME = 'ws:';
const DEFAULT_TLS_PORT = '443';
// A dotted IPv4 address as the URL parser writes one.
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '[::1]' || (IPV4.test(host) && host.startsWith('127.'));

/**
 * The name of the server as a page in a browser authenticated it, which is what a ticket is
 * asked for; `undefined` when nothing authenticated it, and then the client asks for no ticket.
 *
 * - `local`: `spki:<fingerprint>/<db>`, when the host is loopback and the document carries the
 *   fingerprint: whoever started the world on this machine wrote it there.
 * - `private`, over TLS only: the address the browser's certificate check vouched for,
 *   `ip:<address>:<port>/<db>` for an address literal and `dns:<host>:<port>/<db>` otherwise, the
 *   host as the URL parser spells it with one trailing dot removed, the port always written. A
 *   fingerprint counts for nothing here: a browser enforces no pin.
 * - `official`, `test`: none.
 *
 * A world accepts a ticket only for a name it lists, so a name the client did not authenticate
 * would let one host pass a player's ticket on to another world.
 */
export function worldNameFor(target: WorldTarget): string | undefined {
  const { kind, db, fingerprint } = target;
  if (kind !== 'local' && kind !== 'private') return undefined;
  let url: URL;
  try {
    url = new URL(target.uri);
  } catch {
    return undefined;
  }
  const address = url.hostname.startsWith('[') || IPV4.test(url.hostname);
  const host = address ? url.hostname : url.hostname.replace(/\.$/, '');
  const tls = url.protocol === TLS_SCHEME;
  if (kind === 'local') {
    const named = fingerprint !== undefined && isLoopback(host);
    return named && (tls || url.protocol === PLAIN_SCHEME)
      ? `spki:${fingerprint}/${db}`
      : undefined;
  }
  if (!tls) return undefined;
  const port = url.port === '' ? DEFAULT_TLS_PORT : url.port;
  return `${address ? 'ip' : 'dns'}:${host}:${port}/${db}`;
}

/** The host a ticket source reaches: `fetch` for the ticket route, `location` for the sign-in,
 *  and `setTimeout` for the time it gives the account service to answer. */
export interface TicketHost {
  readonly fetch?: unknown;
  readonly location?: unknown;
  readonly setTimeout?: unknown;
}

export interface IdTokenTicketSourceOptions {
  /** The account service's issuer: the OIDC client's issuer, and where the ticket route is. */
  readonly issuer: string;
  readonly oidc: Pick<OidcClient, 'beginSignIn' | 'renewOrExchange'>;
}

const TICKET_ROUTE = '/ticket';
/** A ticket is 32 random bytes as unpadded base64url. */
export const TICKET_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const STATUS_UNAUTHORIZED = 401;
/** How long a ticket may take, sign-in renewal included, before the service counts as out of
 *  reach. A request that never answers would otherwise leave the player with no gate at all. */
export const TICKET_DEADLINE_MS = 15_000;

/** What one request to the ticket route gave: a ticket, a token it does not take, or nothing. */
type Posted = { readonly ticket: string } | 'token-refused' | 'none';

/**
 * The source of a page that signs in to the account service itself. It holds the ID token in
 * memory only, sends it to the issuer's ticket route and nowhere else, and writes nothing to
 * storage: a reload asks the OIDC client again.
 */
export function createIdTokenTicketSource(
  host: TicketHost | undefined,
  options: IdTokenTicketSourceOptions,
): TicketSource {
  const { issuer, oidc } = options;
  const url = (issuer.endsWith('/') ? issuer.slice(0, -1) : issuer) + TICKET_ROUTE;
  let idToken: string | undefined;
  let signingIn = false;

  async function post(token: string, world: string): Promise<Posted> {
    const fetchFn = host?.fetch;
    if (typeof fetchFn !== 'function') return 'none';
    const res = (await fetchFn(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ world }),
    })) as { readonly ok?: unknown; readonly status?: unknown; readonly json?: unknown };
    if (res.status === STATUS_UNAUTHORIZED) return 'token-refused';
    if (res.ok !== true || typeof res.json !== 'function') return 'none';
    const body: unknown = await res.json();
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'none';
    const ticket = Object.hasOwn(body, 'ticket') ? (body as { ticket: unknown }).ticket : undefined;
    return typeof ticket === 'string' && TICKET_SHAPE.test(ticket) ? { ticket } : 'none';
  }

  async function ask(world: string): Promise<TicketOutcome> {
    try {
      // Two rounds at most: a held token the route refuses is renewed once.
      for (let round = 0; round < 2; round += 1) {
        if (idToken === undefined) {
          const renewed = await oidc.renewOrExchange();
          if (renewed.kind === 'transient-error') return { kind: 'unreachable' };
          if (renewed.kind !== 'ok') return { kind: 'sign-in-needed' };
          idToken = renewed.token;
        }
        const posted = await post(idToken, world);
        if (posted === 'none') return { kind: 'unreachable' };
        if (posted !== 'token-refused') return { kind: 'ticket', ticket: posted.ticket };
        idToken = undefined;
      }
      return { kind: 'sign-in-needed' };
    } catch {
      return { kind: 'unreachable' };
    }
  }

  return {
    ticket(world) {
      const asked = ask(world);
      const setTimer = host?.setTimeout;
      if (typeof setTimer !== 'function') return asked;
      // A ticket that arrives after the deadline is never presented, and lapses unspent.
      const late = new Promise<TicketOutcome>((resolve) => {
        setTimer(() => resolve({ kind: 'unreachable' }), TICKET_DEADLINE_MS);
      });
      return Promise.race([asked, late]);
    },

    async signIn() {
      if (signingIn) return false;
      signingIn = true;
      try {
        const begun = await oidc.beginSignIn();
        if (begun.kind !== 'ready') return false;
        const location = host?.location as { assign?: unknown } | null | undefined;
        if (typeof location?.assign !== 'function') return false;
        // Called on `location`: the browser's `assign` refuses any other receiver.
        (location as { assign(address: string): void }).assign(begun.authorizationUrl);
        return true;
      } catch {
        return false;
      } finally {
        signingIn = false;
      }
    },
  };
}

/** The own member `key` of `value`; `undefined` when it has none. */
function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** What the shell's `worldTicket` verb answered, read strictly: own members only, and a ticket
 *  only when it has a ticket's shape. Anything else is the service out of reach. */
function shellTicketOutcome(answer: unknown): TicketOutcome {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
    return { kind: 'unreachable' };
  }
  const kind = own(answer, 'kind');
  if (kind === 'ticket') {
    const ticket = own(answer, 'ticket');
    return typeof ticket === 'string' && TICKET_SHAPE.test(ticket)
      ? { kind: 'ticket', ticket }
      : { kind: 'unreachable' };
  }
  if (kind === 'none') return { kind: 'none' };
  if (kind === 'steam-not-running' || kind === 'refused') return { kind: 'failed' };
  return { kind: 'unreachable' };
}

/**
 * The source of a page in a desktop shell: `verb` is the shell bridge's `worldTicket`. The shell
 * signs the player in and names the world itself, so the verb is called with no argument, the
 * name this page would give is not used, and no login token reaches the page. There is no
 * sign-in for the page to start: each ask is the shell's own attempt, and `signIn` answers false.
 */
export function createShellTicketSource(verb: () => unknown): TicketSource {
  return {
    async ticket() {
      try {
        return shellTicketOutcome(await verb());
      } catch {
        return { kind: 'unreachable' };
      }
    },
    signIn: () => Promise.resolve(false),
  };
}

export type FirstContactOutcome =
  | { readonly kind: 'entitled' }
  | { readonly kind: 'not-entitled' }
  /** The world's build checks no account: the join is the module's to answer. */
  | { readonly kind: 'no-check' }
  | { readonly kind: 'sign-in-needed' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'refused'; readonly reason: string }
  /** The contact's connection dropped, or another one replaced it, while the contact ran. */
  | { readonly kind: 'superseded' };

export interface FirstContactDeps {
  readonly tickets: TicketSource;
  readonly world: string;
  /** Calls the world's `check_account` procedure with the ticket and resolves its answer. */
  readonly check: (ticket: string) => Promise<unknown>;
  /** Whether the connection this contact runs on is still the live one. */
  readonly live: () => boolean;
}

/** `check_account`'s refusal when the world's request to the account service got no answer
 *  (`REJECT_CHECK_UNANSWERED`, server-module/src/account_checks.rs). Matched exactly. */
const ERR_CHECK_UNANSWERED = 'the account service gave no answer';
/** Its refusal on a build that names no account service (`REJECT_BUILD_CHECKS_NOTHING`). */
const ERR_BUILD_CHECKS_NOTHING = 'this server checks no account';
/** A refusal the player is shown: the world's host chooses the text, so it is short and plain. */
const SHOWN_REASON = /^[\x20-\x7e]{1,160}$/;

/** What `check_account` answered, `{ ok }` or `{ err }` as the SDK decodes a result. */
function outcomeOfCheck(answer: unknown): FirstContactOutcome {
  if (typeof answer !== 'object' || answer === null) return { kind: 'refused', reason: '' };
  if (Object.hasOwn(answer, 'ok')) {
    const { ok } = answer as { ok: unknown };
    if (ok === true) return { kind: 'entitled' };
    if (ok === false) return { kind: 'not-entitled' };
    return { kind: 'refused', reason: '' };
  }
  const err = Object.hasOwn(answer, 'err') ? (answer as { err: unknown }).err : undefined;
  if (typeof err !== 'string') return { kind: 'refused', reason: '' };
  if (err === ERR_CHECK_UNANSWERED) return { kind: 'unreachable' };
  if (err === ERR_BUILD_CHECKS_NOTHING) return { kind: 'no-check' };
  return { kind: 'refused', reason: SHOWN_REASON.test(err) ? err : '' };
}

/**
 * A world's first contact with this identity: get a ticket, hand it to the world's
 * `check_account`, and say what the world answered. Total. `live` is asked after each wait: a
 * ticket is presented, and an answer kept, only while the connection is still the live one.
 * The ticket lives in this call only. A source with no ticket for this world answers as a world
 * that checks no account does (the join is the module's to answer), and a source whose own
 * sign-in failed as a check that failed with no reason to show.
 */
export async function firstContact(deps: FirstContactDeps): Promise<FirstContactOutcome> {
  let asked: TicketOutcome;
  try {
    asked = await deps.tickets.ticket(deps.world);
  } catch {
    return { kind: 'unreachable' };
  }
  if (asked.kind === 'none') return { kind: 'no-check' };
  if (asked.kind === 'failed') return { kind: 'refused', reason: '' };
  if (asked.kind !== 'ticket') return { kind: asked.kind };
  if (!deps.live()) return { kind: 'superseded' };
  let outcome: FirstContactOutcome;
  try {
    outcome = outcomeOfCheck(await deps.check(asked.ticket));
  } catch {
    outcome = { kind: 'refused', reason: '' };
  }
  return deps.live() ? outcome : { kind: 'superseded' };
}

export type WorldEntry =
  | { readonly kind: 'join' }
  | { readonly kind: 'first-contact' }
  | { readonly kind: 'moved'; readonly movedAtMs: number };

/**
 * What a connection does at a world's door, from its own two rows there: a move record means the
 * character plays under another identity, so nothing is sent; a world that knows the identity is
 * joined, and it answers; one that does not is asked to check the account first.
 */
export function worldEntryFor(rows: {
  readonly known: boolean;
  readonly movedAtMs: number | undefined;
}): WorldEntry {
  if (rows.movedAtMs !== undefined) return { kind: 'moved', movedAtMs: rows.movedAtMs };
  return rows.known ? { kind: 'join' } : { kind: 'first-contact' };
}

/** What raises, changes or lowers the gate a world puts in front of play. */
export type WorldGateEvent =
  | { readonly kind: 'entitled' }
  | { readonly kind: 'not-entitled' }
  | { readonly kind: 'sign-in-needed' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'moved'; readonly movedAtMs: number }
  /** The own player row arrived. The shell does not report it while the world says that the account
   *  does not own the game (`lowerGateOnJoin`, shell/menu.ts). */
  | { readonly kind: 'joined' }
  /** The world erased the player at their own request (`Connection.unbindWorldAccount`). */
  | { readonly kind: 'removed' }
  /** The world's door let nobody in. */
  | { readonly kind: 'door'; readonly why: DoorWhy }
  /** A knock at the world's door is in flight. */
  | { readonly kind: 'door-asked' }
  /** The world's door let this tab in. */
  | { readonly kind: 'door-passed' };

/** Why a world's door let nobody in: it wants a password (`required`), the one given is `wrong`,
 *  there were too many tries (`locked`), it is `busy`, the world is `closed`, the door `refused`
 *  for another reason, or it gave no answer that can be read (`away`). */
export type DoorWhy = 'required' | 'wrong' | 'locked' | 'busy' | 'closed' | 'refused' | 'away';

/** Whether a door that answered `why` is waiting for a password. */
export function doorAsksPassword(why: DoorWhy): boolean {
  return why === 'required' || why === 'wrong' || why === 'locked';
}

export type WorldGateState =
  | { readonly phase: 'hidden' }
  | { readonly phase: 'sign-in' }
  | { readonly phase: 'unreachable' }
  | { readonly phase: 'not-owned' }
  | { readonly phase: 'refused'; readonly reason: string }
  | { readonly phase: 'moved'; readonly movedAtMs: number }
  | { readonly phase: 'removed' }
  /** The world's door keeps the page out; `knocking` while a knock is in flight. */
  | { readonly phase: 'door'; readonly why: DoorWhy; readonly knocking: boolean };

export const WORLD_GATE_INITIAL: WorldGateState = { phase: 'hidden' };

/**
 * Pure reducer of the gate. The last report wins. An account the world accepted lowers the gate
 * from every phase. The own player row lowers it too, except while the character plays on
 * another client or the world erased it: that row can still be in the store when either is
 * reported. A door's report
 * raises the door's phase from every phase; a knock in flight and a pass change that phase alone.
 */
export function worldGateStep(state: WorldGateState, event: WorldGateEvent): WorldGateState {
  switch (event.kind) {
    case 'entitled':
      return WORLD_GATE_INITIAL;
    case 'joined':
      return state.phase === 'moved' || state.phase === 'removed' ? state : WORLD_GATE_INITIAL;
    case 'sign-in-needed':
      return { phase: 'sign-in' };
    case 'unreachable':
      return { phase: 'unreachable' };
    case 'not-entitled':
      return { phase: 'not-owned' };
    case 'refused':
      return { phase: 'refused', reason: event.reason };
    case 'moved':
      return { phase: 'moved', movedAtMs: event.movedAtMs };
    case 'removed':
      return { phase: 'removed' };
    case 'door':
      return { phase: 'door', why: event.why, knocking: false };
    case 'door-asked':
      return state.phase === 'door' && !state.knocking ? { ...state, knocking: true } : state;
    case 'door-passed':
      return state.phase === 'door' ? WORLD_GATE_INITIAL : state;
  }
}
