// net/bindTicket.ts — the ticket source of a page a friends server's own gate served to a browser.
//
// The page holds no login token and no session at the account service. On the player's press it
// leaves for the service by a top-level form post that carries the page's origin, the world's
// database and a challenge; the service signs the player in on its own origin, asks for consent,
// and sends the browser back to `/bind-return#code=<code>`. The page that loads there takes the
// fragment off its address, and the source redeems the code once, with the verifier the challenge
// was made from, for the one-use ticket the world checks.
//
// The verifier is the only thing kept, in this tab's storage, from the press to the return. A
// code, a ticket and the verifier are never logged, and nothing here reads a cookie or the
// device's storage. Everything the source reaches is INJECTED, so every branch runs in node with
// no DOM.

import { drawRandomBytes, storageMethod } from './hostAccess';
import {
  TICKET_DEADLINE_MS,
  TICKET_SHAPE,
  type TicketOutcome,
  type TicketSource,
} from './worldTicket';

/** The one path the account service sends a browser back to. */
export const BIND_RETURN_PATH = '/bind-return';
/** The sessionStorage key a tab keeps its verifier under, from the press to the return. */
export const BIND_VERIFIER_KEY = 'mr.bindVerifier.v1';

/** How long a returned code is held: the account service redeems one for this long. */
export const BIND_CODE_LIFE_MS = 60_000;

const BIND_ROUTE = '/bind';
const REDEEM_ROUTE = '/bind/redeem';
const VERIFIER_BYTES = 32;
const SHA256_BYTES = 32;
/** A return's whole fragment: the code, 32 random bytes as unpadded base64url, and nothing else. */
const RETURNED_CODE = /^#code=([A-Za-z0-9_-]{43})$/;
/** A verifier as the account service takes one. */
const VERIFIER_SHAPE = /^[A-Za-z0-9._~-]{43,128}$/;
const STATUS_OK = 200;

/** What the source reaches. Every member is read defensively: it may be missing, and it may throw. */
export interface BindHost {
  readonly location?: unknown;
  readonly history?: unknown;
  readonly sessionStorage?: unknown;
  readonly crypto?: unknown;
  readonly document?: unknown;
  readonly fetch?: unknown;
  readonly setTimeout?: unknown;
  readonly performance?: unknown;
}

/** A code a page load came back with, and this tab's verifier for it; `undefined`: nothing to
 *  redeem. */
export type BindReturn = { readonly code: string; readonly verifier: string } | undefined;

/** This tab's verifier, read and then removed whatever it is. `undefined` when there is none of
 *  a verifier's shape, or when it could not be removed: a verifier that stays is not used. */
function takeVerifier(host: BindHost): string | undefined {
  let stored: unknown;
  try {
    stored = storageMethod(host, 'sessionStorage', 'getItem')?.(BIND_VERIFIER_KEY);
  } catch {
    stored = undefined;
  }
  try {
    const remove = storageMethod(host, 'sessionStorage', 'removeItem');
    if (remove === undefined) return undefined;
    remove(BIND_VERIFIER_KEY);
  } catch {
    return undefined;
  }
  return typeof stored === 'string' && VERIFIER_SHAPE.test(stored) ? stored : undefined;
}

/**
 * Takes a return off the page. Only at `BIND_RETURN_PATH`: the fragment is read, the address is
 * replaced by `/` (so the code is in neither the address bar nor the tab's history), and the
 * tab's verifier is read and removed. The answer is a code only when the fragment is exactly one
 * code, the address was replaced, and the tab held a verifier; a cancelled bind, a fragment of
 * any other shape and a return in a tab that started no bind all answer `undefined`. On any
 * other path nothing is read or changed. Total; it makes no request.
 */
export function takeBindReturn(host: BindHost | undefined): BindReturn {
  try {
    const location = host?.location as
      | { readonly pathname?: unknown; readonly hash?: unknown }
      | null
      | undefined;
    if (host === undefined || location?.pathname !== BIND_RETURN_PATH) return undefined;
    const { hash } = location;
    let replaced = false;
    try {
      const history = host.history as { replaceState?: unknown } | null | undefined;
      if (typeof history?.replaceState === 'function') {
        // Called on `history`: the browser's `replaceState` refuses any other receiver.
        (history as { replaceState(data: null, unused: string, url: string): void }).replaceState(
          null,
          '',
          '/',
        );
        replaced = true;
      }
    } catch {
      replaced = false;
    }
    const verifier = takeVerifier(host);
    const code = typeof hash === 'string' ? RETURNED_CODE.exec(hash)?.[1] : undefined;
    return replaced && code !== undefined && verifier !== undefined
      ? { code, verifier }
      : undefined;
  } catch {
    return undefined;
  }
}

/** What this page load came back with, taken once, when this module is evaluated: `entry.ts` does
 *  that before the page asks for the rest of the client or for the wasm. */
export const PAGE_BIND_RETURN: BindReturn = takeBindReturn(globalThis as BindHost);

/**
 * Whether the page at `origin` is the world at `uri`: an `https:` page and a `wss:` world on one
 * host and port. Only such a page was served by the world's own gate, whose policy allows the
 * post and the redemption, and only its origin is one the account service sends a browser back
 * to for this world. Pure and total.
 */
export function pageIsWorld(origin: string, uri: string): boolean {
  try {
    const page = new URL(origin);
    const world = new URL(uri);
    return page.protocol === 'https:' && world.protocol === 'wss:' && page.host === world.host;
  } catch {
    return false;
  }
}

export interface BindTicketSource extends TicketSource {
  /** Whether a code still waits for its one redemption. */
  holdsCode(): boolean;
}

export interface BindTicketSourceOptions {
  /** The account service's origin; one trailing `/` is ignored. */
  readonly issuer: string;
  /** The world's database name. */
  readonly db: string;
  /** What this page load came back with (`PAGE_BIND_RETURN` in the page). */
  readonly returned: BindReturn;
}

/** Unpadded base64url. */
function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** The challenge of `verifier`: the unpadded base64url of the SHA-256 of its ASCII bytes.
 *  `undefined` when the host has no digest or it gives no SHA-256. */
async function challengeOf(host: BindHost, verifier: string): Promise<string | undefined> {
  const subtle = (host.crypto as { readonly subtle?: unknown } | null | undefined)?.subtle as
    | { readonly digest?: unknown }
    | null
    | undefined;
  const digest = subtle?.digest;
  if (typeof digest !== 'function') return undefined;
  const ascii = Uint8Array.from(verifier, (c) => c.charCodeAt(0));
  const hashed = new Uint8Array(
    await (digest as (algorithm: string, data: Uint8Array) => Promise<ArrayBuffer>).call(
      subtle,
      'SHA-256',
      ascii,
    ),
  );
  return hashed.length === SHA256_BYTES ? base64Url(hashed) : undefined;
}

interface FormElement {
  method: string;
  action: string;
  appendChild(child: unknown): unknown;
  submit?: unknown;
}
interface InputElement {
  type: string;
  name: string;
  value: string;
}
interface FormDocument {
  readonly createElement?: unknown;
  readonly body?: { readonly appendChild?: unknown } | null;
}

/**
 * The source of a page a friends server's gate served to a browser.
 *
 * `ticket` redeems the code this page load came back with: one request, to the account service's
 * redemption route, carrying the code and the verifier and no credentials. The code is forgotten
 * before that request is awaited, so it is sent once whatever the answer; with no code there is
 * no request and the answer is `sign-in-needed`. A redemption that gives no ticket (a refusal,
 * which the page sees as a failed request, a limit, an error, no answer within the deadline) is
 * `unreachable`, and starts no bind by itself.
 *
 * `holdsCode` answers whether a code waits that the service would still take: it is false once
 * the host's clock says `BIND_CODE_LIFE_MS` have passed since the source was made, and a host
 * with no clock counts no time. `ticket` reads no clock: a code it is asked for is sent once
 * whatever its age, and the service's refusal of a lapsed one is `unreachable`.
 *
 * `signIn` is the player's press: it makes a verifier, keeps it in this tab's storage, and posts
 * the page's origin, the database and the verifier's challenge to the account service as a
 * navigation. It resolves false, leaving no verifier behind, when any step fails.
 */
export function createBindTicketSource(
  host: BindHost | undefined,
  options: BindTicketSourceOptions,
): BindTicketSource {
  const issuer = options.issuer.endsWith('/') ? options.issuer.slice(0, -1) : options.issuer;
  const { db } = options;
  let held = options.returned;
  let pressing = false;

  /** The host's clock, in milliseconds; `undefined` when it has none that answers a number. */
  function clock(): number | undefined {
    try {
      const performance = host?.performance as { readonly now?: unknown } | null | undefined;
      if (typeof performance?.now !== 'function') return undefined;
      // Called on `performance`: the browser's `now` refuses any other receiver.
      const now: unknown = (performance as { now(): unknown }).now();
      return typeof now === 'number' && Number.isFinite(now) ? now : undefined;
    } catch {
      return undefined;
    }
  }
  const heldSince = held === undefined ? undefined : clock();

  /** Whether the held code has outlived its life, by the host's clock. */
  function lapsed(): boolean {
    if (heldSince === undefined) return false;
    const now = clock();
    return now !== undefined && now - heldSince >= BIND_CODE_LIFE_MS;
  }

  async function redeem(returned: NonNullable<BindReturn>): Promise<TicketOutcome> {
    try {
      const fetchFn = host?.fetch;
      if (typeof fetchFn !== 'function') return { kind: 'unreachable' };
      const res = (await fetchFn(`${issuer}${REDEEM_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `code=${returned.code}&verifier=${returned.verifier}`,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      })) as
        | { readonly ok?: unknown; readonly status?: unknown; readonly json?: unknown }
        | null
        | undefined;
      if (res?.status !== STATUS_OK || res.ok !== true || typeof res.json !== 'function') {
        return { kind: 'unreachable' };
      }
      const body: unknown = await res.json();
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return { kind: 'unreachable' };
      }
      const ticket = Object.hasOwn(body, 'ticket')
        ? (body as { ticket: unknown }).ticket
        : undefined;
      return typeof ticket === 'string' && TICKET_SHAPE.test(ticket)
        ? { kind: 'ticket', ticket }
        : { kind: 'unreachable' };
    } catch {
      return { kind: 'unreachable' };
    }
  }

  /** The form the press submits, its three fields in place; `undefined` when the host's document
   *  cannot make or take one. */
  function bindForm(
    origin: string,
    challenge: string,
  ): { readonly attachAndSubmit: () => void } | undefined {
    const doc = host?.document as FormDocument | null | undefined;
    const create = doc?.createElement;
    const body = doc?.body;
    if (typeof create !== 'function' || typeof body?.appendChild !== 'function') return undefined;
    const form = create.call(doc, 'form') as FormElement;
    form.method = 'POST';
    form.action = `${issuer}${BIND_ROUTE}`;
    for (const [name, value] of [
      ['return', origin],
      ['db', db],
      ['challenge', challenge],
    ] as const) {
      const input = create.call(doc, 'input') as InputElement;
      input.type = 'hidden';
      input.name = name;
      input.value = value;
      form.appendChild(input);
    }
    if (typeof form.submit !== 'function') return undefined;
    return {
      attachAndSubmit: () => {
        (body as { appendChild(child: unknown): unknown }).appendChild(form);
        (form as { submit(): void }).submit();
      },
    };
  }

  return {
    holdsCode: () => held !== undefined && !lapsed(),

    ticket() {
      const returned = held;
      held = undefined;
      if (returned === undefined) return Promise.resolve({ kind: 'sign-in-needed' });
      const asked = redeem(returned);
      const setTimer = host?.setTimeout;
      if (typeof setTimer !== 'function') return asked;
      // A ticket that arrives after the deadline is never presented, and lapses unspent.
      const late = new Promise<TicketOutcome>((resolve) => {
        setTimer(() => resolve({ kind: 'unreachable' }), TICKET_DEADLINE_MS);
      });
      return Promise.race([asked, late]);
    },

    async signIn() {
      if (pressing || host === undefined) return false;
      pressing = true;
      let stored = false;
      try {
        const origin = (host.location as { readonly origin?: unknown } | null | undefined)?.origin;
        if (typeof origin !== 'string' || origin === '') return false;
        const bytes = drawRandomBytes(host, VERIFIER_BYTES);
        if (bytes === undefined) return false;
        const verifier = base64Url(bytes);
        const challenge = await challengeOf(host, verifier);
        if (challenge === undefined) return false;
        // From here to the submit nothing is awaited: the verifier is stored only for a form
        // that is ready to leave, and the page leaves in the turn that stored it.
        const form = bindForm(origin, challenge);
        const setItem = storageMethod(host, 'sessionStorage', 'setItem');
        if (form === undefined || setItem === undefined) return false;
        stored = true;
        setItem(BIND_VERIFIER_KEY, verifier);
        form.attachAndSubmit();
        stored = false;
        return true;
      } catch {
        return false;
      } finally {
        pressing = false;
        if (stored) {
          try {
            storageMethod(host, 'sessionStorage', 'removeItem')?.(BIND_VERIFIER_KEY);
          } catch {
            // The storage refused: there is nothing else to remove it with.
          }
        }
      }
    },
  };
}
