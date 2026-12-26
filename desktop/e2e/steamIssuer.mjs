// The account service of the desktop e2e's Steam sign-in, with the Steam it asks: the service's
// `local-dev` profile on its fixed port, started in this process over the repository's Steam fake
// (account-service/test-util/steamStub.ts), which only a start in code can name. Run under plain
// Node from account-service/, with `MR_ACCOUNT_DATA_DIR` naming a directory of the run's own.
//
// Once the service listens, one JSON line on stdout says where everything is:
//   { "issuer", "control", "owner", "stranger" }
// `owner` and `stranger` are the two Steam players' SteamIDs. `control` is a loopback listener of
// this script's own:
//   GET /ticket/owner?identity=…     a fresh ticket of that player for that identity, as hex
//   GET /ticket/stranger?identity=…
//   GET /authentications             how many AuthenticateUserTicket requests the fake received
//   GET /ticket-requests             how many `POST /ticket` requests the account service received
import { subscribe } from 'node:diagnostics_channel';
import { createServer } from 'node:http';
import { startServer } from '../../account-service/src/server.ts';
import { startSteamStub } from '../../account-service/test-util/steamStub.ts';

const PLAYERS = { owner: '76561198000000101', stranger: '76561198000000202' };
const AUTHENTICATE_PATH = '/ISteamUserAuth/AuthenticateUserTicket/v1/';

// Counted as Node hands each request to its server, before the service reads any of it: a request
// the service refuses is counted too. The service's own server is not reachable from here.
let ticketRequests = 0;
let control;
subscribe('http.server.request.start', ({ request, server }) => {
  if (server === control || request.method !== 'POST') return;
  if (new URL(request.url ?? '/', 'http://service.invalid').pathname === '/ticket') {
    ticketRequests += 1;
  }
});

const steam = await startSteamStub();
const service = await startServer(
  {
    MR_ACCOUNT_PROFILE: 'local-dev',
    MR_ACCOUNT_DATA_DIR: process.env.MR_ACCOUNT_DATA_DIR,
    MR_STEAM_APP_ID: String(steam.appId),
    MR_STEAM_WEB_API_KEY: steam.key,
  },
  (line) => console.error(line),
  { steamBaseUrl: steam.url },
);

control = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://control.invalid');
  const player = /^\/ticket\/(owner|stranger)$/.exec(url.pathname)?.[1];
  const identity = url.searchParams.get('identity');
  let body;
  if (request.method === 'GET' && player !== undefined && identity !== null) {
    body = steam.issueTicket(PLAYERS[player], identity);
  } else if (request.method === 'GET' && url.pathname === '/authentications') {
    body = String(steam.requests.filter((asked) => asked.path === AUTHENTICATE_PATH).length);
  } else if (request.method === 'GET' && url.pathname === '/ticket-requests') {
    body = String(ticketRequests);
  }
  response.writeHead(body === undefined ? 404 : 200, { 'content-type': 'text/plain' });
  response.end(body ?? 'not found');
});
await new Promise((resolve, reject) => {
  control.once('error', reject);
  control.listen(0, '127.0.0.1', resolve);
});

console.log(
  JSON.stringify({
    issuer: service.config.issuer,
    control: `http://127.0.0.1:${control.address().port}`,
    ...PLAYERS,
  }),
);

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    control.close();
    control.closeAllConnections();
    Promise.allSettled([service.close(), steam.close()]).then(() => process.exit(0));
  });
}
