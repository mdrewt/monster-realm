// The launcher window's preload: it gives the address form its one function of the shell.

import { contextBridge, ipcRenderer } from 'electron';
import { LAUNCHER_BRIDGE_GLOBAL, type LauncherBridge } from '../../launcher/src/bridge';
import { OPEN_WORLD_CHANNEL } from './channels';

const bridge: LauncherBridge = {
  openWorld: (entry) => ipcRenderer.invoke(OPEN_WORLD_CHANNEL, entry),
};
contextBridge.exposeInMainWorld(LAUNCHER_BRIDGE_GLOBAL, bridge);
