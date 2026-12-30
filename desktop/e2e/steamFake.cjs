// A stand-in for `steamworks.js` in the desktop e2e: Electron loads this file ahead of the app
// (`-r`), and the app's `require('steamworks.js')` then answers the object below. The app's own
// code is unchanged. It does as a control file says, so a test starts and stops "Steam", and
// opens and closes its overlay, under a running app:
//
//   { "running": false }
//   { "running": true, "overlay": false }
//   { "running": true, "overlay": true, "tickets": "http://127.0.0.1:<port>/ticket/<player>" }
//   { "running": true, "overlay": false, "keyboard": true }
//   { "running": true, "overlay": false, "keyboard": "undrawn" }
//
// `running` and `tickets` are read at every call. A ticket is fetched from `tickets`, with the
// identity the app asked for: the rig's Steam fake issues it, so a ticket made for another
// identity is refused where a real one would be. `overlay` (absent: false) is read on a timer
// while Steam runs, and each change of it is reported to every handler registered for
// `GameOverlayActivated`.
//
// `keyboard` (absent: false) says whether Steam has an on-screen keyboard to show. A call of
// `utils.showFloatingGamepadTextInput` answers `false` at once without one, and while one is
// shown. Else it shows it: the overlay is reported open, whatever `overlay` says, until the timer
// reads that `keyboard` is no longer true. Then the overlay is reported closed (unless `overlay`
// is true) and the call answers `true`. The keyboard types nothing: the test does. While `keyboard`
// is "undrawn", Steam accepts a call and draws nothing: the call is never answered, no keyboard is
// shown and no overlay is reported. Every call is recorded in `<control file>.keyboard`, the JSON
// array of this process's calls so far, each `{ mode, x, y, width, height }`.
//
// Each `init` forgets every registration, as the binding does, and a shown keyboard, whose call is
// then never answered.
// Without `MR_E2E_STEAM` this file changes nothing.

const { readFileSync, renameSync, writeFileSync } = require('node:fs');
const Module = require('node:module');

const controlFile = process.env.MR_E2E_STEAM;
const OVERLAY_ACTIVATED = 331;
/** How often the control file is read for the overlay and the shown keyboard. */
const OVERLAY_READ_MS = 25;

function steamState() {
  const state = JSON.parse(readFileSync(controlFile, 'utf8'));
  if (state.running !== true) throw new Error('Steam is not running (the e2e stand-in)');
  return state;
}

/** The callbacks registered since the last `init`. */
const registrations = new Set();
/** The last state of the overlay the timer acted on. */
let overlayOpen = false;
/** Answers the call whose keyboard is shown; `undefined` while none is. */
let answerShown;
/** Every call for the keyboard so far. */
const keyboardCalls = [];

function reportOverlay(overlay) {
  if (overlay === overlayOpen) return;
  overlayOpen = overlay;
  for (const { id, handler } of [...registrations]) {
    if (id !== OVERLAY_ACTIVATED) continue;
    try {
      handler({ active: overlay });
    } catch (error) {
      console.error('the e2e stand-in: an overlay handler threw:', error);
    }
  }
}

function readOverlay() {
  let state;
  try {
    state = steamState();
  } catch {
    return;
  }
  const answerClosed = state.keyboard === true ? undefined : answerShown;
  if (answerClosed !== undefined) answerShown = undefined;
  reportOverlay(state.overlay === true || answerShown !== undefined);
  // After the report: the overlay is closed before the call is answered.
  answerClosed?.(true);
}

/** Add `call` to the record, renamed into place: a test never reads half a file. */
function recordKeyboardCall(call) {
  keyboardCalls.push(call);
  const file = `${controlFile}.keyboard`;
  writeFileSync(`${file}.next`, JSON.stringify(keyboardCalls));
  renameSync(`${file}.next`, file);
}

const client = {
  auth: {
    async getAuthTicketForWebApi(identity) {
      const { tickets } = steamState();
      const answer = await fetch(`${tickets}?identity=${encodeURIComponent(identity)}`);
      if (answer.status !== 200) throw new Error(`the rig issued no ticket: ${answer.status}`);
      const bytes = Buffer.from((await answer.text()).trim(), 'hex');
      return { getBytes: () => bytes, cancel: () => undefined };
    },
  },
  callback: {
    register(id, handler) {
      const registration = { id, handler };
      registrations.add(registration);
      return {
        disconnect() {
          registrations.delete(registration);
        },
      };
    },
  },
  utils: {
    async showFloatingGamepadTextInput(mode, x, y, width, height) {
      recordKeyboardCall({ mode, x, y, width, height });
      const { keyboard } = steamState();
      if (keyboard === 'undrawn') return new Promise(() => undefined);
      if (keyboard !== true || answerShown !== undefined) return false;
      return new Promise((resolve) => {
        answerShown = resolve;
      });
    },
  },
};

const standIn = {
  SteamCallback: { GameOverlayActivated: OVERLAY_ACTIVATED },
  init() {
    registrations.clear();
    answerShown = undefined;
    steamState();
    return client;
  },
  electronEnableSteamOverlay() {},
};

if (controlFile !== undefined && controlFile !== '') {
  const load = Module._load;
  Module._load = function loadWithSteamStandIn(request, ...rest) {
    return request === 'steamworks.js' ? standIn : load.call(this, request, ...rest);
  };
  setInterval(readOverlay, OVERLAY_READ_MS).unref();
}
