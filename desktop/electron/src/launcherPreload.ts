// The launcher window's preload: it gives the launcher page the shell's functions for joining a
// world by address, for the worlds this shell hosts, for opening one of them to friends, for the
// official server the build names and for what the shell has to tell the player. Each is checked
// again in the main process. One function it answers itself: `overlayOpen`, from the window's
// arguments and the main process's messages. Of what the page hands `showKeyboard`, four finite
// numbers and nothing else go to the main process.

import { contextBridge, ipcRenderer } from 'electron';
import { keyboardRequests } from '../../../client/src/platform/keyboard';
import { watchOverlay } from '../../../client/src/platform/overlay';
import { LAUNCHER_BRIDGE_GLOBAL, type LauncherBridge } from '../../launcher/src/bridge';
import {
  FRIENDS_CLOSE_CHANNEL,
  FRIENDS_COPY_CHANNEL,
  FRIENDS_HOSTED_CHANNEL,
  FRIENDS_OPEN_CHANNEL,
  FRIENDS_SHOW_GAME_CHANNEL,
  FRIENDS_STATUS_CHANNEL,
  LAUNCHER_KEYBOARD_CHANNEL,
  MESSAGE_HELD_CHANNEL,
  MESSAGE_NEXT_CHANNEL,
  OFFICIAL_OFFERED_CHANNEL,
  OFFICIAL_OPEN_CHANNEL,
  OPEN_WORLD_CHANNEL,
  OVERLAY_CHANNEL,
  WORLDS_CREATE_CHANNEL,
  WORLDS_LIST_CHANNEL,
  WORLDS_OPEN_CHANNEL,
  WORLDS_REMOVE_CHANNEL,
  WORLDS_TELEMETRY_CHANNEL,
} from './channels';
import { OVERLAY_OPEN_ARG } from './windows';

const keyboard = keyboardRequests((x, y, width, height) =>
  ipcRenderer.invoke(LAUNCHER_KEYBOARD_CHANNEL, x, y, width, height),
);

const bridge: LauncherBridge = {
  openWorld: (entry, password) => ipcRenderer.invoke(OPEN_WORLD_CHANNEL, entry, password),
  worlds: {
    list: () => ipcRenderer.invoke(WORLDS_LIST_CHANNEL),
    create: (name) => ipcRenderer.invoke(WORLDS_CREATE_CHANNEL, name),
    open: (id) => ipcRenderer.invoke(WORLDS_OPEN_CHANNEL, id),
    remove: (id) => ipcRenderer.invoke(WORLDS_REMOVE_CHANNEL, id),
    telemetry: (id, on) => ipcRenderer.invoke(WORLDS_TELEMETRY_CHANNEL, id, on),
    friends: {
      hosted: () => ipcRenderer.invoke(FRIENDS_HOSTED_CHANNEL),
      status: (id) => ipcRenderer.invoke(FRIENDS_STATUS_CHANNEL, id),
      open: (id, request) => ipcRenderer.invoke(FRIENDS_OPEN_CHANNEL, id, request),
      close: () => ipcRenderer.invoke(FRIENDS_CLOSE_CHANNEL),
      copyInvite: () => ipcRenderer.invoke(FRIENDS_COPY_CHANNEL),
      showGame: () => ipcRenderer.invoke(FRIENDS_SHOW_GAME_CHANNEL),
    },
  },
  official: {
    offered: () => ipcRenderer.invoke(OFFICIAL_OFFERED_CHANNEL),
    open: () => ipcRenderer.invoke(OFFICIAL_OPEN_CHANNEL),
  },
  messages: {
    next: (closed) => ipcRenderer.invoke(MESSAGE_NEXT_CHANNEL, closed),
    onHeld: (listener) => {
      ipcRenderer.on(MESSAGE_HELD_CHANNEL, () => listener());
    },
  },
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
contextBridge.exposeInMainWorld(LAUNCHER_BRIDGE_GLOBAL, bridge);
