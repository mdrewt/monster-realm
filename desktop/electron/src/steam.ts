// The Steamworks binding: initialise Steam and enable its overlay, and nothing more. The app
// runs without Steam when it is absent.

/** The part of `steamworks.js` the shell calls. */
export interface SteamBinding {
  init(appId: number): unknown;
  electronEnableSteamOverlay(): void;
}

/**
 * Initialise Steam under the app id in `appIdText` (the content of `steam_appid.txt`) and enable
 * the overlay; `true` when both ran. A missing or malformed id, a binding that does not load and
 * a Steam client that is not running all answer `false`, and the overlay is enabled only after
 * an initialisation that succeeded.
 */
export function initSteam(deps: {
  readonly appIdText: string | undefined;
  load(): SteamBinding;
}): boolean {
  const appId = deps.appIdText?.trim() ?? '';
  if (!/^[0-9]{1,10}$/.test(appId)) return false;
  try {
    const steam = deps.load();
    steam.init(Number(appId));
    steam.electronEnableSteamOverlay();
    return true;
  } catch {
    return false;
  }
}
