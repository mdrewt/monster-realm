// The game window's preload: the hook that hands the page its shell document and its shell
// bridge before any page script runs. It runs sandboxed, so it has `contextBridge` and
// `ipcRenderer` and nothing of Node; neither object crosses to the page, only the document's
// plain data and the bridge's functions. One function it answers itself: `overlayOpen`, from the
// window's arguments and the main process's messages. Of what a page hands `showKeyboard`, four
// finite numbers and nothing else go to the main process.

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
  SAVE_FILE_CHANNEL,
  SHOW_KEYBOARD_CHANNEL,
  WORLD_TICKET_CHANNEL,
} from './channels';
import { OVERLAY_OPEN_ARG, SHELL_DOC_ARG } from './windows';

/** Whether this build names an account service for worlds (../build.mjs writes it in). */
declare const __MR_WORLD_TICKETS__: boolean;

const argument = process.argv.filter((arg) => arg.startsWith(SHELL_DOC_ARG)).at(-1);
if (argument !== undefined) {
  const document: unknown = JSON.parse(decodeURIComponent(argument.slice(SHELL_DOC_ARG.length)));
  contextBridge.exposeInMainWorld(SHELL_CONFIG_GLOBAL, document);
}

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
