// net/worldDoor.ts — the door of a friends server as a joiner meets it. A host that shares a world
// keeps a door on the world's own address (`POST /v1/door`): it says whether this tab may come in,
// asks for the world's password when the world has one, and gives the tab an identity the world
// admits. Three pieces, each with its dependencies injected:
//   - `knockAt`: what one knock came to, read from the door's answers;
//   - `pageDoorPost`: the one request a page makes, to the door of its own origin;
//   - `createDoorPass`: the pass that holds a page's connection back until the door lets it in.
// A password passes through `knockAt` and the post and is kept by none of them: it is in no
// outcome, no event, no storage area and no console line.

import type { DoorWhy, WorldGateEvent } from './worldTicket';

export const DOOR_PATH = '/v1/door';
/** How long a door has to answer one request. */
export const DOOR_DEADLINE_MS = 15_000;
/** The longest token a host mints, in bytes. */
export const DOOR_TOKEN_MAX_BYTES = 4096;

// Every character the shape takes is one byte, so a shaped token's length is its size in bytes.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Whether `value` is shaped like a token a host mints: three non-empty base64url segments joined
 *  by '.', at most `DOOR_TOKEN_MAX_BYTES` bytes. */
export function isTokenShaped(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= DOOR_TOKEN_MAX_BYTES && TOKEN_SHAPE.test(value)
  );
}

/** Send one door request: the JSON `body`, and `token` as a Bearer credential when given. */
export type DoorPost = (
  body: string,
  token: string | undefined,
) => Promise<{ readonly status: number; readonly body: string }>;

/** What a knock brings to the door: the tab's token and the password typed, each if there is
 *  one. */
export interface DoorGiven {
  readonly token?: string;
  readonly password?: string;
}

/** What a knock at a server's door came to. */
export type DoorOutcome =
  /** Admitted, or a server with no door. `token`: the credential of the identity the door made. */
  | { readonly kind: 'enter'; readonly token?: string }
  | { readonly kind: 'password'; readonly why: 'required' | 'wrong' | 'locked' }
  /** The door answered and let nobody in, for a reason that is not the password: it is busy, the
   *  world is closed, or (`other`) it is unavailable or could not read the request. */
  | { readonly kind: 'refused'; readonly why: 'busy' | 'closed' | 'other' }
  /** No answer, or one that cannot be read. */
  | { readonly kind: 'away' };

const AWAY: DoorOutcome = { kind: 'away' };

function objectOf(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== 'string') return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Knock once with the token and the password given. A token the server does not know
 * (`401 bad-token`) is left out of one more request, so a knock is at most two requests. `token` in
 * an `enter` is set only when the request carried none and the answer's `token` is shaped like one.
 * Total: a post that rejects, throws or answers nothing readable is `away`.
 */
export function knockAt(post: DoorPost, given: DoorGiven): Promise<DoorOutcome> {
  const body = JSON.stringify(given.password === undefined ? {} : { password: given.password });
  const ask = async (token: string | undefined): Promise<DoorOutcome> => {
    let status: unknown;
    let text: unknown;
    try {
      ({ status, body: text } = await post(body, token));
    } catch {
      return AWAY;
    }
    if (status === 404) return { kind: 'enter' };
    if (status === 429) return { kind: 'password', why: 'locked' };
    if (status === 400) return { kind: 'refused', why: 'other' };
    const answer = objectOf(text);
    const error = answer?.error;
    if (status === 503) {
      return { kind: 'refused', why: error === 'busy' || error === 'closed' ? error : 'other' };
    }
    if (status === 200 && answer?.admitted === true) {
      return token === undefined && isTokenShaped(answer.token)
        ? { kind: 'enter', token: answer.token }
        : { kind: 'enter' };
    }
    if (status === 401 && error === 'password-required') {
      return { kind: 'password', why: 'required' };
    }
    if (status === 403 && error === 'wrong-password') return { kind: 'password', why: 'wrong' };
    // The one more request carries no token, so it cannot come here again.
    if (status === 401 && error === 'bad-token' && token !== undefined) return ask(undefined);
    return AWAY;
  };
  return ask(given.token);
}

/** What the page's post reaches. Each member is read defensively. */
export interface DoorHost {
  readonly fetch?: unknown;
  readonly location?: unknown;
  readonly setTimeout?: unknown;
}

/** The door of the page `host` shows, or `undefined` when the page's origin is not
 *  `https://<authority>` and nothing more. */
function doorOf(host: DoorHost | undefined): string | undefined {
  try {
    const origin = (host?.location as { readonly origin?: unknown } | null | undefined)?.origin;
    if (typeof origin !== 'string' || !origin.startsWith('https://')) return undefined;
    return new URL(origin).origin === origin ? origin + DOOR_PATH : undefined;
  } catch {
    return undefined;
  }
}

// One fixed reason for every failed post: an error of the page's fetch is never passed on.
const NO_ANSWER = 'the door gave no answer';

/**
 * The post of a page at the door of its own origin: one `fetch` a call, to
 * `<location.origin>/v1/door` and nowhere else, with no cookie and no redirect followed. It rejects
 * when the page has no such door or no `fetch`, when the request fails, when the answer has no
 * numeric status, and when `DOOR_DEADLINE_MS` pass on the host's timer before the whole answer is
 * read (the request itself is not aborted).
 */
export function pageDoorPost(host: DoorHost | undefined): DoorPost {
  return (body, token) =>
    new Promise((resolve, reject) => {
      const fail = (): void => reject(new Error(NO_ANSWER));
      const address = doorOf(host);
      const send = host?.fetch;
      if (address === undefined || typeof send !== 'function') {
        fail();
        return;
      }
      const timer = host?.setTimeout;
      if (typeof timer === 'function') timer(fail, DOOR_DEADLINE_MS);
      const request = async (): Promise<{ status: number; body: string }> => {
        const response: { readonly status?: unknown; text(): Promise<string> } = await send(
          address,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            },
            body,
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'error',
          },
        );
        const status = response.status;
        if (typeof status !== 'number') throw new Error(NO_ANSWER);
        return { status, body: await response.text() };
      };
      request().then(resolve, fail);
    });
}

export interface DoorPassDeps {
  /** One knock at the page's own door. */
  readonly knock: (given: DoorGiven) => Promise<DoorOutcome>;
  /** The tab's token for this world, if it holds one. Read at each knock. */
  readonly token: () => string | undefined;
  /** Keep the token of the identity the door made as this tab's token for this world. */
  readonly keep: (token: string) => void;
  /** What the world's gate shows next. */
  readonly report: (event: WorldGateEvent) => void;
  /** The door let this tab in. Called once. */
  readonly enter: () => void;
}

export interface DoorPass {
  /** Knock once. Does nothing while a knock is in flight and after the door let the tab in. */
  knock(password?: string): void;
  /** Whether the door let this tab in. */
  passed(): boolean;
}

function whyOf(outcome: Exclude<DoorOutcome, { kind: 'enter' }>): DoorWhy {
  if (outcome.kind === 'away') return 'away';
  return outcome.why === 'other' ? 'refused' : outcome.why;
}

/**
 * The pass of one page load. Each knock that is not ignored tells the gate it asks
 * (`door-asked`), knocks with the tab's token and the password given, and then either keeps the
 * door's token, counts as passed, lowers the gate (`door-passed`) and enters, in that order, or
 * tells the gate why nobody was let in (`door`). It never knocks by itself: no timer and no retry
 * after any outcome. A dependency that throws on the way to the door's answer ends that knock as
 * `away`; one that throws after it changes nothing else: a pass still enters. The pass is never
 * left in flight and `knock` never throws.
 */
export function createDoorPass(deps: DoorPassDeps): DoorPass {
  let passed = false;
  let asking = false;

  const outcomeOf = async (password: string | undefined): Promise<DoorOutcome> => {
    try {
      deps.report({ kind: 'door-asked' });
      const token = deps.token();
      const outcome = await deps.knock({
        ...(token === undefined ? {} : { token }),
        ...(password === undefined ? {} : { password }),
      });
      if (outcome.kind === 'enter' && outcome.token !== undefined) deps.keep(outcome.token);
      return outcome;
    } catch {
      return AWAY;
    }
  };

  // The gate or the connection failed in its own code: the pass stands as the door left it, and
  // what comes after the failed call still runs. The page's gate handler records its own
  // failures (main.ts `onWorldGate`), so nothing is lost here.
  const quietly = (call: () => void): void => {
    try {
      call();
    } catch {
      // Recorded by the callee.
    }
  };

  const knock = async (password: string | undefined): Promise<void> => {
    asking = true;
    const outcome = await outcomeOf(password);
    asking = false;
    if (outcome.kind !== 'enter') {
      quietly(() => deps.report({ kind: 'door', why: whyOf(outcome) }));
      return;
    }
    passed = true;
    quietly(() => deps.report({ kind: 'door-passed' }));
    quietly(deps.enter);
  };

  return {
    knock: (password) => {
      if (!asking && !passed) void knock(password);
    },
    passed: () => passed,
  };
}
