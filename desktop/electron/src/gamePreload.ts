// The game window's preload: the hook that hands the page its shell document and its shell
// bridge before any page script runs. It runs sandboxed, so it has `contextBridge` and
// `ipcRenderer` and nothing of Node; neither object crosses to the page, only the document's
// plain data and the bridge's functions.

import { contextBridge, ipcRenderer } from 'electron';
import { SHELL_CONFIG_GLOBAL } from '../../../client/src/net/shellDocument';
import { SHELL_HOST_GLOBAL } from '../../../client/src/platform/shellHost';
import type { ShellBridge } from '../../launcher/src/bridge';
import { ACCOUNT_TOKEN_CHANNEL, OPEN_EXTERNAL_CHANNEL, SAVE_FILE_CHANNEL } from './channels';
import { SHELL_DOC_ARG } from './windows';

const argument = process.argv.filter((arg) => arg.startsWith(SHELL_DOC_ARG)).at(-1);
if (argument !== undefined) {
  const document: unknown = JSON.parse(decodeURIComponent(argument.slice(SHELL_DOC_ARG.length)));
  contextBridge.exposeInMainWorld(SHELL_CONFIG_GLOBAL, document);
}

const bridge: ShellBridge = {
  openExternal: (url) => ipcRenderer.invoke(OPEN_EXTERNAL_CHANNEL, url),
  saveFile: (file) => ipcRenderer.invoke(SAVE_FILE_CHANNEL, file),
  accountToken: () => ipcRenderer.invoke(ACCOUNT_TOKEN_CHANNEL),
};
contextBridge.exposeInMainWorld(SHELL_HOST_GLOBAL, bridge);
