// The launcher page's entry: mount the address form on the shell's launcher bridge, the entry
// for the official server where the shell offers one, and the list of the shell's own worlds
// where the shell hosts any. Where the shell can open a world to
// friends, a world's Friends button shows its settings panel in the place of both (who may join
// and, where the shell keeps it, the world's telemetry setting); a launcher that opens while this
// shell is hosting a world shows that world's panel from the start. The question before a world is
// deleted and what the shell tells the player are frames over the page. A pad moves the focus and
// presses the page's controls (`padKeys.ts`), except while the shell says its overlay is open, and
// types in the text fields on the shell's keyboard or on the page's own.

import { overlayReason } from '../../../client/src/platform/overlay';
import { mountAddressForm } from './addressForm';
import { LAUNCHER_BRIDGE_GLOBAL, type LauncherBridge } from './bridge';
import { createFrames } from './frames';
import { mountMessages } from './messages';
import { mountOfficialEntry } from './officialEntry';
import { mountPadKeys } from './padKeys';
import './style.css';
import { mountWorldList } from './worldList';
import { mountWorldSettings } from './worldSettings';

const bridge = (globalThis as unknown as Record<string, LauncherBridge | undefined>)[
  LAUNCHER_BRIDGE_GLOBAL
];
// One way to close for every part of the page. Closing the launcher ends the app or closes the
// world to friends, which would cut short whatever the shell is doing for the world list or the
// friends panel, so nothing closes it meanwhile.
let worldList: ReturnType<typeof mountWorldList> | undefined;
let worldSettings: { busy(): boolean } | undefined;
const close = (): void => {
  if (worldList?.busy() !== true && worldSettings?.busy() !== true) window.close();
};
const root = document.getElementById('launcher');
if (root !== null) {
  mountAddressForm(root, {
    openWorld: (entry, password) =>
      bridge === undefined
        ? Promise.resolve({ ok: false, reason: 'this page is not running in the desktop shell' })
        : bridge.openWorld(entry, password),
    storage: window.localStorage,
    close,
  });
}
const friendsRoot = document.getElementById('friends');
const start = document.getElementById('start');
if (start !== null) {
  // After the address form, whose status line is the page's first.
  const officialRoot = document.createElement('section');
  officialRoot.id = 'official';
  start.append(officialRoot);
  mountOfficialEntry(officialRoot, { official: bridge?.official });
}
const friends = bridge?.worlds?.friends;
const telemetry = bridge?.worlds?.telemetry;
/** Show the friends panel of `world` in the place of the list and the form; `back` returns. */
const showFriends = (world: { id: string; name: string }, back: boolean): void => {
  if (friendsRoot === null || friends === undefined || worldSettings?.busy() === true) return;
  const leave = (): void => {
    if (worldSettings?.busy() === true) return;
    worldSettings = undefined;
    friendsRoot.replaceChildren();
    if (start !== null) start.hidden = false;
  };
  if (start !== null) start.hidden = true;
  worldSettings = mountWorldSettings(friendsRoot, {
    friends,
    world,
    ...(back ? { back: leave } : {}),
    ...(telemetry === undefined ? {} : { telemetry: (on) => telemetry(world.id, on) }),
  });
};
const frames = createFrames(document);
const worldsRoot = document.getElementById('worlds');
if (worldsRoot !== null && bridge?.worlds !== undefined) {
  // After the address form, which takes the focus first: the list moves it to the first world
  // only while nothing has been typed.
  worldList = mountWorldList(worldsRoot, {
    worlds: bridge.worlds,
    frames,
    close,
    formatTime: (ms) => new Date(ms).toLocaleString(),
    ...(friends === undefined ? {} : { friends: (world) => showFriends(world, true) }),
  });
}
const messages = bridge?.messages;
if (messages !== undefined) {
  // After the first list, which gives the first world the focus a closed message goes back to.
  void Promise.resolve(worldList?.listed).then(() => mountMessages(messages, frames));
}
// Through the keys and clicks the parts above already handle.
mountPadKeys(
  window,
  overlayReason(() => bridge?.overlayOpen),
  bridge?.showKeyboard,
);
// A launcher beside a world this shell is hosting is that world's friends window.
void friends?.hosted().then(
  (hosted) => {
    if (hosted !== null) showFriends(hosted, false);
  },
  () => undefined,
);
