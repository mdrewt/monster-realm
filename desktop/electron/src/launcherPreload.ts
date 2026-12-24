// The launcher window's preload: it gives the launcher page the shell's functions for joining a
// world by address and for the worlds this shell hosts. Each is checked again in the main process.

import { contextBridge, ipcRenderer } from 'electron';
import { LAUNCHER_BRIDGE_GLOBAL, type LauncherBridge } from '../../launcher/src/bridge';
import {
  OPEN_WORLD_CHANNEL,
  WORLDS_CREATE_CHANNEL,
  WORLDS_LIST_CHANNEL,
  WORLDS_OPEN_CHANNEL,
  WORLDS_REMOVE_CHANNEL,
} from './channels';

const bridge: LauncherBridge = {
  openWorld: (entry) => ipcRenderer.invoke(OPEN_WORLD_CHANNEL, entry),
  worlds: {
    list: () => ipcRenderer.invoke(WORLDS_LIST_CHANNEL),
    create: (name) => ipcRenderer.invoke(WORLDS_CREATE_CHANNEL, name),
    open: (id) => ipcRenderer.invoke(WORLDS_OPEN_CHANNEL, id),
    remove: (id) => ipcRenderer.invoke(WORLDS_REMOVE_CHANNEL, id),
  },
};
contextBridge.exposeInMainWorld(LAUNCHER_BRIDGE_GLOBAL, bridge);
