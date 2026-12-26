// A stand-in for `steamworks.js` in the desktop e2e: Electron loads this file ahead of the app
// (`-r`), and the app's `require('steamworks.js')` then answers the object below. The app's own
// code is unchanged. It does as a control file says, read at every call, so a test starts and
// stops "Steam" under a running app:
//
//   { "running": false }
//   { "running": true, "tickets": "http://127.0.0.1:<port>/ticket/<player>" }
//
// A ticket is fetched from `tickets`, with the identity the app asked for: the rig's Steam fake
// issues it, so a ticket made for another identity is refused where a real one would be.
// Without `MR_E2E_STEAM` this file changes nothing.

const { readFileSync } = require('node:fs');
const Module = require('node:module');

const controlFile = process.env.MR_E2E_STEAM;

function steamState() {
  const state = JSON.parse(readFileSync(controlFile, 'utf8'));
  if (state.running !== true) throw new Error('Steam is not running (the e2e stand-in)');
  return state;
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
};

const standIn = {
  init() {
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
}
