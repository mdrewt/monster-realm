// The windows' options and the refusals every window and the session carry. The Electron objects
// are taken structurally, so these run against fakes.

import { isOwnUrl } from './origin';
import type { SettingsTexts } from './settings';

/** The process argument that carries the shell document to the game window's preload. */
export const SHELL_DOC_ARG = '--mr-shell-doc=';
/** The process argument a window's preload finds when the window was created while Steam's
 *  overlay was open (./overlaySignal); a window created while it was closed has none. */
export const OVERLAY_OPEN_ARG = '--mr-overlay-open';

/** The process argument that carries the player's settings to the game window's preload. */
export const SETTINGS_ARG = '--mr-settings=';

type WindowOptions = { webPreferences: Record<string, unknown> } & Record<string, unknown>;

function windowOptions(
  preload: string,
  title: string,
  extra: Record<string, unknown>,
): WindowOptions {
  return {
    width: 1280,
    height: 720,
    useContentSize: true,
    title,
    backgroundColor: '#000000',
    webPreferences: {
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      devTools: false,
      ...extra,
    },
  };
}

/** The game window: hardened, with the world's document handed to its preload as one argument
 *  (percent-encoded, so no character of an address is read as a switch or splits the argument).
 *  `partition` names the session the window's page runs in when it is not the default one: a
 *  pinned world's (./tlsPin). `overlayOpen` is Steam's overlay at this moment: its argument
 *  follows the document's when it is open. `settings` is what the shell keeps of the player's
 *  (./settings), encoded as the document is; with none kept there is no argument for it. */
export function gameWindowOptions(
  preload: string,
  documentJson: string,
  partition?: string,
  overlayOpen = false,
  settings: SettingsTexts = {},
): WindowOptions {
  return windowOptions(preload, 'Monster Realm', {
    additionalArguments: [
      SHELL_DOC_ARG + encodeURIComponent(documentJson),
      ...(overlayOpen ? [OVERLAY_OPEN_ARG] : []),
      ...(Object.keys(settings).length === 0
        ? []
        : [SETTINGS_ARG + encodeURIComponent(JSON.stringify(settings))]),
    ],
    ...(partition === undefined ? {} : { partition }),
  });
}

/** The launcher window: hardened the same way; it is handed no document, and the overlay's
 *  argument alone when Steam's overlay is open at this moment. */
export function launcherWindowOptions(preload: string, overlayOpen = false): WindowOptions {
  return windowOptions(
    preload,
    'Monster Realm',
    overlayOpen ? { additionalArguments: [OVERLAY_OPEN_ARG] } : {},
  );
}

type Environment = Readonly<Record<string, string | undefined>>;

/** Whether `env` says Steam's Big Picture mode (also a Steam Deck's gaming mode) started the app.
 *  Steam says so only in the environment of what it starts, so a later change of its mode is not
 *  seen. */
export function fromBigPicture(env: Environment): boolean {
  return env.SteamTenfoot === '1' || env.SteamGamepadUI === '1';
}

/** `options`, made full screen where `env` is a start from Big Picture mode: it shows a window at
 *  the size it was made and offers a pad no way to change that. Elsewhere it is left a window the
 *  player can move and maximise. */
export function onScreen(options: WindowOptions, env: Environment): WindowOptions {
  return fromBigPicture(env) ? { ...options, fullscreen: true } : options;
}

export interface ForwardWindow {
  isDestroyed(): boolean;
  readonly webContents: { isCrashed(): boolean };
  isMinimized(): boolean;
  restore(): void;
  focus(): void;
}

/** Bring `win` in front of the app's other windows and give it the focus; `focus` does both, for a
 *  full-screen window too. Nothing where there is no window, or its page has died: a dead window in
 *  front would leave a pad no way out. */
export function bringForward(win: ForwardWindow | undefined): void {
  if (win === undefined || win.isDestroyed() || win.webContents.isCrashed()) return;
  if (win.isMinimized()) win.restore();
  win.focus();
}

export interface HardenableContents {
  // biome-ignore lint/suspicious/noExplicitAny: Electron's listeners differ per event.
  on(event: string, listener: (...args: any[]) => void): unknown;
  setWindowOpenHandler(handler: (details: unknown) => { action: 'deny' }): void;
  setWebRTCIPHandlingPolicy(policy: string): void;
}

interface Preventable {
  preventDefault(): void;
}

/**
 * Refuse, for one window's contents on `scheme`: a navigation or redirect of any frame to an
 * address that is not the window's own, every new window, every attached webview, and a page's
 * attempt to keep its window from closing. WebRTC is kept from sending UDP around a proxy.
 */
export function hardenContents(contents: HardenableContents, scheme: string): void {
  const stayHome = (event: Preventable & { readonly url?: string }, url?: string): void => {
    if (!isOwnUrl(event.url ?? url ?? '', scheme)) event.preventDefault();
  };
  contents.on('will-navigate', stayHome);
  contents.on('will-redirect', stayHome);
  contents.on('will-frame-navigate', stayHome);
  contents.on('will-attach-webview', (event: Preventable) => event.preventDefault());
  // Preventing this event is what lets the window close over a page's `beforeunload`.
  contents.on('will-prevent-unload', (event: Preventable) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
}

export interface HardenableSession {
  setPermissionRequestHandler(
    handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void,
  ): void;
  setPermissionCheckHandler(handler: (...args: unknown[]) => boolean): void;
  setDevicePermissionHandler(handler: (...args: unknown[]) => boolean): void;
  on(event: 'will-download', listener: (event: Preventable) => void): unknown;
}

/** Refuse every permission request and check, every device, and every download: a file the
 *  client makes is saved through the bridge's `saveFile` alone. */
export function hardenSession(session: HardenableSession): void {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
  session.on('will-download', (event) => event.preventDefault());
}
