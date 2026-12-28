// The Steamworks binding: initialise Steam, enable its overlay, hear when the overlay opens and
// closes, and ask Steam for the ticket the account service exchanges. Its on-screen keyboard is
// asked for in ./steamKeyboard. The app runs without Steam when it is absent.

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
  /** Steam's callbacks. A registration reports until the binding's next `init`. */
  readonly callback: {
    register(callback: number, handler: (payload: unknown) => void): unknown;
  };
  readonly utils: {
    /** Show Steam's floating keyboard clear of a rectangle of the window's drawn area, in device
     *  pixels. `false` at once: Steam declined. `true`: it was shown and has been dismissed. */
    showFloatingGamepadTextInput(
      mode: number,
      x: number,
      y: number,
      width: number,
      height: number,
    ): Promise<boolean>;
  };
}

/** The part of `steamworks.js` the shell calls. */
export interface SteamBinding {
  init(appId: number): SteamClient;
  electronEnableSteamOverlay(): void;
  /** The callbacks this build of the binding lists. The published build lists none for the
   *  overlay; the project's own build does (../steamworks). */
  readonly SteamCallback: { readonly GameOverlayActivated?: number };
}

/** Whether `payload`, as the overlay's callback gives it (`{ active }`), says the overlay opened. */
function saysOpen(payload: unknown): boolean {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    Object.hasOwn(payload, 'active') &&
    (payload as { active: unknown }).active === true
  );
}

/**
 * Initialise Steam under the app id in `appIdText` (the content of `steam_appid.txt`) and, unless
 * `overlay` is `false`, enable the overlay's drawing; the client when every step asked for ran. A
 * missing or malformed id, a binding that does not load and a Steam client that is not running
 * all answer `undefined`, and the overlay is enabled only after an initialisation that succeeded.
 *
 * `onOverlay` hears whether Steam's overlay is open. Every call says closed first: an `init` ends
 * whatever an earlier one registered, and with no client the overlay is closed. So an overlay that
 * is open while a later call runs reads closed until Steam next reports it. A call that got a
 * client then registers for the overlay's callback on it, as its last step, so each opening and
 * closing Steam reports is told until the next call. Where the binding lists no such callback or
 * the registration fails the client is answered all the same and nothing more is told. A throw of
 * `onOverlay` reaches neither the answer nor Steam's callback.
 */
export function initSteam(deps: {
  readonly appIdText: string | undefined;
  load(): SteamBinding;
  readonly overlay?: boolean;
  readonly onOverlay?: (open: boolean) => void;
}): SteamClient | undefined {
  const { onOverlay } = deps;
  const tell = (open: boolean): void => {
    try {
      onOverlay?.(open);
    } catch {
      // The listener's fault is not Steam's.
    }
  };
  tell(false);
  const appId = deps.appIdText?.trim() ?? '';
  if (!/^[0-9]{1,10}$/.test(appId)) return undefined;
  let steam: SteamBinding;
  let client: SteamClient;
  try {
    steam = deps.load();
    client = steam.init(Number(appId));
    if (deps.overlay !== false) steam.electronEnableSteamOverlay();
  } catch {
    return undefined;
  }
  if (onOverlay !== undefined) {
    try {
      const overlayActivated = steam.SteamCallback.GameOverlayActivated;
      // The handle is not kept: in this build a registration lasts until the next `init` whether
      // or not anything holds its handle.
      if (overlayActivated !== undefined) {
        client.callback.register(overlayActivated, (payload) => tell(saysOpen(payload)));
      }
    } catch {
      // No overlay state from this client: Steam's other answers do not depend on it.
    }
  }
  return client;
}

/** The service a ticket is made for; the account service asks Steam for the same identity. */
const STEAM_TICKET_IDENTITY = 'monster-realm-account';
/** How long Steam may take to answer a ticket request. */
const STEAM_TICKET_TIMEOUT_S = 20;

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
