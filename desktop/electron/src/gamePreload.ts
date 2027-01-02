// The game window's preload: the hook that hands the page its shell document and its shell
// bridge before any page script runs. It runs sandboxed, so it has `contextBridge` and
// `ipcRenderer` and nothing of Node; neither object crosses to the page, only the document's
// plain data and the bridge's functions. One function it answers itself: `overlayOpen`, from the
// window's arguments and the main process's messages. Of what a page hands `showKeyboard`, four
// finite numbers and nothing else go to the main process. It also carries the player's settings
// (./settings) into the page's storage before the client reads them, and hands the page's back.

import { contextBridge, ipcRenderer } from 'electron';
import { SHELL_CONFIG_GLOBAL } from '../../../client/src/net/shellDocument';
import { keyboardRequests } from '../../../client/src/platform/keyboard';
import { watchOverlay } from '../../../client/src/platform/overlay';
import { SHELL_HOST_GLOBAL } from '../../../client/src/platform/shellHost';
import type { ShellBridge } from '../../launcher/src/bridge';
import {
  ACCOUNT_TOKEN_CHANNEL,
  OPEN_EXTERNAL_CHANNEL,
  OVERLAY_CHANNEL,
  PLAYER_SETTINGS_CHANNEL,
  SAVE_FILE_CHANNEL,
  SHOW_KEYBOARD_CHANNEL,
  WORLD_TICKET_CHANNEL,
} from './channels';
import { carrySettings, type SettingsTexts } from './settings';
import { OVERLAY_OPEN_ARG, SETTINGS_ARG, SHELL_DOC_ARG } from './windows';

/** Whether this build names an account service for worlds (../build.mjs writes it in). */
declare const __MR_WORLD_TICKETS__: boolean;

/** How often a page's settings are looked at for a change to hand over. */
const SETTINGS_LOOK_MS = 1_000;

/** The JSON value the main process passed under `name`, or `undefined`. */
function passed(name: string): unknown {
  const argument = process.argv.filter((arg) => arg.startsWith(name)).at(-1);
  return argument === undefined
    ? undefined
    : JSON.parse(decodeURIComponent(argument.slice(name.length)));
}

const document = passed(SHELL_DOC_ARG);
if (document !== undefined) contextBridge.exposeInMainWorld(SHELL_CONFIG_GLOBAL, document);

const keyboard = keyboardRequests((x, y, width, height) =>
  ipcRenderer.invoke(SHOW_KEYBOARD_CHANNEL, x, y, width, height),
);

const bridge: ShellBridge = {
  openExternal: (url) => ipcRenderer.invoke(OPEN_EXTERNAL_CHANNEL, url),
  saveFile: (file) => ipcRenderer.invoke(SAVE_FILE_CHANNEL, file),
  accountToken: () => ipcRenderer.invoke(ACCOUNT_TOKEN_CHANNEL),
  // The page's arguments stop here: the main process names the world itself.
  ...(__MR_WORLD_TICKETS__ ? { worldTicket: () => ipcRenderer.invoke(WORLD_TICKET_CHANNEL) } : {}),
  overlayOpen: watchOverlay({
    open: process.argv.includes(OVERLAY_OPEN_ARG),
    told: (listener) => {
      ipcRenderer.on(OVERLAY_CHANNEL, (_event, open: unknown) => listener(open));
    },
    presses: window,
    // What Steam's keyboard types reaches the page as key presses, with the overlay still open.
    typing: keyboard.pending,
  }),
  showKeyboard: keyboard.show,
};
contextBridge.exposeInMainWorld(SHELL_HOST_GLOBAL, bridge);

const handOver = carrySettings({
  given: (passed(SETTINGS_ARG) ?? {}) as SettingsTexts,
  local: () => window.localStorage,
  session: () => window.sessionStorage,
  hand: (controls, display) => ipcRenderer.send(PLAYER_SETTINGS_CHANNEL, controls, display),
});
// The one event a message still gets out of whether the window closes, the page closes it or the
// page is loaded again: a page that calls `window.close()` may be gone before its `pagehide`. The
// page's own scripts can dispatch the event too, and are not listened to.
window.addEventListener('beforeunload', (event) => {
  if (event.isTrusted) handOver();
});
// A window that is destroyed, or whose page crashes, sends nothing as it goes.
setInterval(handOver, SETTINGS_LOOK_MS);
