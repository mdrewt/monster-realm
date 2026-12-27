// A stand-in for `steamworks.js` in the desktop e2e: Electron loads this file ahead of the app
// (`-r`), and the app's `require('steamworks.js')` then answers the object below. The app's own
// code is unchanged. It does as a control file says, so a test starts and stops "Steam", and
// opens and closes its overlay, under a running app:
//
//   { "running": false }
//   { "running": true, "overlay": false }
//   { "running": true, "overlay": true, "tickets": "http://127.0.0.1:<port>/ticket/<player>" }
//
// `running` and `tickets` are read at every call. A ticket is fetched from `tickets`, with the
// identity the app asked for: the rig's Steam fake issues it, so a ticket made for another
// identity is refused where a real one would be. `overlay` (absent: false) is read on a timer
// while Steam runs, and each change of it is reported to every handler registered for
// `GameOverlayActivated`. Each `init` forgets every registration, as the binding does.
// Without `MR_E2E_STEAM` this file changes nothing.

const { readFileSync } = require('node:fs');
const Module = require('node:module');

const controlFile = process.env.MR_E2E_STEAM;
const OVERLAY_ACTIVATED = 331;
/** How often the control file is read for the overlay. */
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

function readOverlay() {
  let overlay;
  try {
    overlay = steamState().overlay === true;
  } catch {
    return;
  }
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
};

const standIn = {
  SteamCallback: { GameOverlayActivated: OVERLAY_ACTIVATED },
  init() {
    registrations.clear();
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
