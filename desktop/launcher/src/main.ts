// The launcher page's entry: mount the address form on the shell's launcher bridge, and the
// list of the shell's own worlds where the shell hosts any.

import { mountAddressForm } from './addressForm';
import { LAUNCHER_BRIDGE_GLOBAL, type LauncherBridge } from './bridge';
import './style.css';
import { mountWorldList } from './worldList';

const bridge = (globalThis as unknown as Record<string, LauncherBridge | undefined>)[
  LAUNCHER_BRIDGE_GLOBAL
];
const root = document.getElementById('launcher');
if (root !== null) {
  mountAddressForm(root, {
    openWorld: (entry) =>
      bridge === undefined
        ? Promise.resolve({ ok: false, reason: 'this page is not running in the desktop shell' })
        : bridge.openWorld(entry),
    storage: window.localStorage,
    close: () => window.close(),
  });
}
const worldsRoot = document.getElementById('worlds');
if (worldsRoot !== null && bridge?.worlds !== undefined) {
  // After the address form, which takes the focus first: the list moves it to the first world
  // only while nothing has been typed.
  mountWorldList(worldsRoot, {
    worlds: bridge.worlds,
    close: () => window.close(),
    formatTime: (ms) => new Date(ms).toLocaleString(),
  });
}
