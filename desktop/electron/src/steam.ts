// The Steamworks binding: initialise Steam, enable its overlay, and ask Steam for the ticket the
// account service exchanges. The app runs without Steam when it is absent.

/** A Steam ticket for a web API: its bytes, and the call that ends it. */
export interface SteamTicket {
  getBytes(): Uint8Array;
  cancel(): void;
}

/** The part of a `steamworks.js` client the shell calls. */
export interface SteamClient {
  readonly auth: {
    getAuthTicketForWebApi(identity: string, timeoutSeconds?: number): Promise<SteamTicket>;
  };
}

/** The part of `steamworks.js` the shell calls. */
export interface SteamBinding {
  init(appId: number): SteamClient;
  electronEnableSteamOverlay(): void;
}

/**
 * Initialise Steam under the app id in `appIdText` (the content of `steam_appid.txt`) and, unless
 * `overlay` is `false`, enable the overlay; the client when every step asked for ran. A missing
 * or malformed id, a binding that does not load and a Steam client that is not running all
 * answer `undefined`, and the overlay is enabled only after an initialisation that succeeded.
 */
export function initSteam(deps: {
  readonly appIdText: string | undefined;
  load(): SteamBinding;
  readonly overlay?: boolean;
}): SteamClient | undefined {
  const appId = deps.appIdText?.trim() ?? '';
  if (!/^[0-9]{1,10}$/.test(appId)) return undefined;
  try {
    const steam = deps.load();
    const client = steam.init(Number(appId));
    if (deps.overlay !== false) steam.electronEnableSteamOverlay();
    return client;
  } catch {
    return undefined;
  }
}

/** The service a ticket is made for; the account service asks Steam for the same identity. */
export const STEAM_TICKET_IDENTITY = 'monster-realm-account';
/** How long Steam may take to answer a ticket request. */
export const STEAM_TICKET_TIMEOUT_S = 20;

/**
 * A function that asks Steam for one ticket for the account service, or answers `undefined` when
 * Steam gives none. It starts with `client` and, while it holds none, tries `connect()` at each
 * call (Steam may have been started since). A ticket call that fails drops the client, so the
 * next call connects again. It never rejects.
 */
export function steamTickets(deps: {
  readonly client: SteamClient | undefined;
  connect(): SteamClient | undefined;
}): () => Promise<SteamTicket | undefined> {
  let client = deps.client;
  return async () => {
    try {
      client ??= deps.connect();
      if (client === undefined) return undefined;
      return await client.auth.getAuthTicketForWebApi(
        STEAM_TICKET_IDENTITY,
        STEAM_TICKET_TIMEOUT_S,
      );
    } catch {
      client = undefined;
      return undefined;
    }
  };
}
