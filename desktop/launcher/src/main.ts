// The launcher page's entry: mount the address form on the shell's launcher bridge.

import { mountAddressForm } from './addressForm';
import { LAUNCHER_BRIDGE_GLOBAL, type LauncherBridge } from './bridge';
import './style.css';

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
