// What the Electron app's Steamworks binding (`steamworks.js`) gives under the Steam client: a
// session ticket, a ticket for the Web API, and Steam Input. Neither app asks for these yet; this
// reads whether the binding each would call can. Run with Node, Steam running and signed in:
//
//   node node-binding.cjs <path to node_modules/steamworks.js> [app id]
//
// It prints lengths and counts only: never a ticket and never the account's id.

const [bindingPath, appId = '480'] = process.argv.slice(2);
if (bindingPath === undefined)
  throw new Error('usage: node node-binding.cjs <steamworks.js> [app id]');

async function attempt(read) {
  try {
    return await read();
  } catch (error) {
    return `failed: ${String(error.message ?? error)}`;
  }
}

async function main() {
  const steam = require(bindingPath);
  const client = steam.init(Number(appId));
  const player = client.localplayer.getSteamId();
  const result = { binding: 'steamworks.js', appId: Number(appId) };
  result.sessionTicketBytes = await attempt(
    async () => (await client.auth.getSessionTicketWithSteamId(player.steamId64)).getBytes().length,
  );
  result.webApiTicketBytes = await attempt(
    async () =>
      (await client.auth.getAuthTicketForWebApi('monster-realm-shell-compare')).getBytes().length,
  );
  result.inputInitialised = await attempt(async () => {
    client.input.init();
    return true;
  });
  // Steam lists controllers some frames after Steam Input starts: both probes read two seconds on.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  result.controllers = await attempt(async () => client.input.getControllers().length);
  console.log(JSON.stringify(result));
}

main().then(
  () => process.exit(0),
  (error) => {
    console.log(
      JSON.stringify({ binding: 'steamworks.js', error: String(error.message ?? error) }),
    );
    process.exit(1);
  },
);
