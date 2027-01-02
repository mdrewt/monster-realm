# The account service

`account-service/` is the OpenID Connect issuer that game modules trust for player accounts. A
module fetches `<issuer>/.well-known/openid-configuration`, then the key set that document names,
and accepts a token only when one of those keys signed it. Why the issuer is ours, and what it will
check before it signs: `docs/DECISIONS.md`, "The account service is our own small OIDC issuer; Steam
is the only player sign-in" and "Every player must own the game on Steam, for now".

The service serves discovery and its key set. On the two dev profiles a player signs in with an
email and a password, through authorization code with PKCE, and the game client gets an ID token and
a refresh token. Accounts and clients are made by an admin command; there is no sign-up and no reset
mail. The `production` profile signs in through Steam alone, when Steam is configured for it; that
profile does not start in this build (Profiles).

With Steam configured for a profile (`MR_STEAM_APP_ID`), a player signs in with Steam in two ways.
In a browser, the sign-in step sends them to Steam's own sign-in and checks what Steam sends back
(Design, "Steam browser sign-in"): the only step on `production`, and offered beside the password
form on a dev profile. On the desktop, the token endpoint takes a Steam ticket: a desktop client
exchanges the ticket its Steam client made for an ID token, with no browser and no password
(Design, "Steam ticket sign-in"; the Electron app's side of it is in section "Steam", "The desktop
shell's sign-in"). The checks behind both are in section "Steam": asking Steam
whose ticket a ticket is and what licence a player holds, the rule that turns that licence into
"owns the game", our own deny-list, and the settings that say which Steam app a profile checks. A
service with no Steam setting never reaches Steam.

The service answers a world that checks an account itself (`docs/DECISIONS.md`, "A private world checks an account itself: a one-use ticket at first contact, then the account's handle"): `POST /ticket` gives a signed-in player a one-use ticket for one world, and `POST
/world/check` lets that world's server redeem it, and later ask again, without a token of its
own. The module calls `POST /world/check` from its procedures `check_account`,
`check_account_for` and `recheck_account` (`server-module/src/account_checks.rs`), at the address
its build names: `hosted-dev` for a dev build, since the host refuses a request to a loopback
address. The game client's page asks for a ticket (`client/src/net/worldTicket.ts`), and the desktop
shell asks from its main process (`desktop/electron/src/steamTicket.ts`).

The service also serves its half of the browser bind, which signs a player in on the service's own
origin and gets the page of a friend's server a ticket (Design, "The browser bind"). The page a
friends server's own gate serves to a browser starts one (`client/src/net/bindTicket.ts`).

## Design

- **Provider.** [`oidc-provider`](https://github.com/panva/node-oidc-provider) 9.x carries the
  protocol. `src/provider.ts` configures it: the `code` response type only, PKCE with `S256` for
  every client, ES256 ID tokens only, and `openid` as the only scope. Four library features are
  switched off: the built-in sign-in form (it accepts any name), the logout page (it stores a
  session for a caller who never signed in), pushed authorization requests (a record any caller
  can make the store write) and `userinfo` (the ID token is all a client reads).
- **Requests.** One handler stands in front of the provider. A request target that is not a path
  gets `400`. Any other request is answered only when its `Host` header is the issuer's host,
  written as the issuer writes it (no default port), and otherwise gets `421`; a reverse proxy in
  front must pass on the `Host` the client sent. The handler removes `Forwarded` and every
  `X-Forwarded-*` header, and takes the scheme from the issuer, since TLS ends at a reverse proxy.
  The provider builds each URL it publishes from the request it is answering, so without this a
  forged `Host` would put another origin's `jwks_uri` in the discovery document. The provider sees
  the socket's address as the client's, never one a request names. Of a request's cookies it is
  given only the sign-in step's own four (`_interaction`, `_interaction_resume` and their
  signatures); without a sign-in step it is given none. The world-ticket, world-check and bind
  routes take their own paths before the provider (World tickets, World checks, The browser bind).
- **Sign-in.** An authorization request (`/auth`) for a registered client redirects the browser to
  `/interaction/<uid>`, the sign-in step, answered by `src/interactions/router.ts`. The profile's
  sign-in method decides the step: `dev-password` shows the email and password form
  (`src/interactions/devPassword.ts`, pages in `src/interactions/pages.ts`); `steam` sends the
  browser to Steam when Steam is configured (Steam browser sign-in, below) and has no step
  without it, and a `dev-password` profile with Steam configured shows the form with one link to
  that same Steam step. A right password for an entitled account sends the browser on to the client's
  redirect address with a code. A right password for an account that is not entitled gets the
  not-owned page and no code; the page says nothing about the account. A wrong email and a wrong
  password get the same answer, after the same hashing work. The form is tied to its authorization
  request by a signed cookie, and a post is taken only with the issuer's own `Origin`, as
  `application/x-www-form-urlencoded`, of at most 8192 bytes, from a source address that is known
  (Source address, below; `400` otherwise). The pages load nothing from anywhere and cannot be
  framed.
- **No session.** The service keeps no sign-in session: every authorization request runs the
  sign-in step, whatever cookie the browser holds. The provider sets a `_session` cookie when a
  sign-in completes; the service never reads it, and its record expires after a minute. Cookies
  are signed with a key made at each start, so a restart ends the sign-ins in progress (the player
  starts again from the game) and nothing else.
- **Tokens.** The claims are named in `src/claims.ts`. An ID token carries `iss`, `sub`
  (`dev:<uuid>` for a dev account, `steam:<steamid64>` for a Steam player), `aud` (the client id), `mr_ent: ["base-game"]`, `iat` and
  `exp`, one hour later; a request that sends `nonce`, or `max_age` or `prompt=login`, also gets
  `nonce` or `auth_time` back, as OpenID Connect requires. A code is exchanged once, within 60
  seconds, with its PKCE verifier; a second exchange revokes everything that sign-in issued. Every
  refresh spends the refresh token and issues a new one; presenting a spent one revokes the chain.
  A chain ends 30 days after its sign-in: a new refresh token inherits what its predecessor had
  left. The account is read again at every exchange and refresh: when it is gone or not
  entitled the request is refused and the chain revoked, so only an entitled account is ever
  issued a token. A dev account is read from its record; a Steam player's account is the
  profile's entitlement decision (section "Steam", "The decision"), asked each time, and when
  Steam gives no answer the request fails with `500` and nothing is revoked. A code or refresh
  token whose sign-in is earlier than the account's last password reset is refused the same way.
  A Steam player has no password here, so nothing resets: what ends their chain is that decision,
  the reuse of a spent token, or its 30 days. An ID token already issued stays valid until its `exp`.
- **Steam ticket sign-in.** With `MR_STEAM_APP_ID` set, the token endpoint takes the grant
  `urn:monster-realm:steam-ticket` (`src/grants/steamTicket.ts`): `POST /token` as
  `application/x-www-form-urlencoded` with `grant_type`, `client_id` and `steam_ticket`, the hex
  of the ticket the player's Steam client made with
  `GetAuthTicketForWebApi("monster-realm-account")`. Any registered client may use it; the
  desktop shell sends the game client's id, so the token's `aud` is the audience a module
  allows. The answer is `{ "id_token": "…", "expires_in": 3600 }`: an ID token with the claims
  above and `sub` `steam:<steamid64>`, good for an hour. There is no refresh token, no access
  token and no stored record: a desktop client exchanges a fresh ticket for its next token.
  - *The steps, in order; the first that answers ends the exchange.* The source address's limit,
    60 in any minute: every exchange counts, whatever its end. Then a ticket Steam has
    authenticated before, which is remembered with its SteamID (under the SHA-256 of its hex, in
    either letter case; at most 100,000 tickets): while that SteamID's limit is full the ticket
    is refused, and Steam is not asked. Then Steam is asked whose ticket it is
    (`authenticateTicket`, with the identity `monster-realm-account`). Then the limit of the
    SteamID Steam returned, 30 in any hour: over it nothing more is asked. Then the profile's
    entitlement source decides about that SteamID (section "Steam", "The decision").
  - *The answers.* A ticket Steam does not authenticate (not a ticket, not hex, made for another
    identity or app) and a player who is denied or does not own the game get one `400
    invalid_grant` with one description, the same bytes whatever the cause. A full limit is `429
    rate_limited` with `Retry-After`, in seconds. Steam giving no answer, to either question, is
    `503 temporarily_unavailable`. No `steam_ticket`, or a source address that is unknown (Source
    address, below), is `400 invalid_request`, and Steam is not asked. A failure of the store or
    of the signing is `500`, with nothing of the failure in it.
  - *What the limits count.* Only Steam says whose ticket a ticket is, so a ticket seen for the
    first time costs one request to Steam even when its player is over the limit; the
    remembered ticket saves that request for one presented again, and only ever refuses: a
    remembered ticket whose player has room is sent to Steam like any other. A SteamID's limit
    counts the exchanges that were decided, issued or refused; one that Steam failed to answer
    is not counted, so an outage does not lock a player out when it ends. The address limit
    bounds every request to Steam a caller can cause: 60 a minute from one address, made-up
    tickets included.
  - *What is logged.* One line per ID token issued, with the `sub` and the time, before the token
    is sent, and one per failure of the service, with the time and the error's class name. A
    refusal logs nothing, and no line holds a ticket, an address or an error's message.
  - *What it does not stop.* A ticket authenticates for as long as it lives, so whoever captures
    one can sign in as its player until then; the limit per SteamID bounds how often.
- **Steam browser sign-in.** With Steam configured, the sign-in step offers Steam's OpenID 2.0
  sign-in (`src/interactions/steamOpenId.ts`, routed by `src/interactions/router.ts`). OpenID
  names no app: whether the player owns the game is the entitlement source's to say.
  - *Out.* The browser is sent to `https://steamcommunity.com/openid/login` with `openid.mode`
    `checkid_setup`, `openid.realm` the issuer's origin and `openid.return_to` exactly
    `<issuer>/interaction/<uid>/steam?state=<state>`. On `production` the step's page is that
    redirect (`303`); on a dev profile it is the password form with one link to it. The state is
    an HMAC-SHA256 of the sign-in's uid under a key made at each start, so nothing is stored for
    it and a restart ends it with the cookies.
  - *Back.* Steam sends the browser to that address with its reply. The request is tied to its
    sign-in by the same signed cookie as the form. The reply is checked in this order, and one
    that fails any check sends Steam nothing more and signs nobody in: no `openid.` parameter is
    given twice, the namespace is OpenID 2.0 and the mode `id_res`; the one `state` is the
    sign-in's; `openid.op_endpoint` is Steam's address above; `openid.return_to` is the address
    this sign-in was sent out with; `openid.claimed_id` is
    `https://steamcommunity.com/openid/id/<17 digits>` and `openid.identity` equals it;
    `openid.signed` lists `op_endpoint`, `claimed_id`, `identity`, `return_to`, `response_nonce`
    and `assoc_handle`, each of its names once and each a parameter of the reply, and there is a
    signature; the nonce is a UTC second and a suffix, within 300 seconds of this service's clock. Then Steam is asked
    whether the reply is its own: one `POST` of `openid.mode=check_authentication` with the
    signature, the signed list and each field it lists, to Steam's address above and never to one
    the reply names, with a five-second timeout, no retry, no redirect followed and at most
    64 KiB read. Only `200` with OpenID's key-value lines, the 2.0 namespace and `is_valid:true`
    counts as yes. Last, the nonce must not have been seen: it is recorded (under its SHA-256,
    until the window stops admitting it plus the timeout) once Steam has said yes, so nothing a
    caller makes up is stored.
  - *The answers.* The entitlement source then decides about the SteamID in the claimed id. An
    entitled player goes on to the client's redirect address with a code, as `steam:<steamid64>`,
    and from there everything is as for a password sign-in. One who is not entitled gets the
    not-owned page (`403`), and the sign-in stays open. A reply that fails a check, Steam's "no"
    and a nonce seen before get the ended page (`400`), and Steam giving no answer, to the check
    or about ownership, gets a page saying so (`503`): both end the sign-in, and no answer says
    which check failed. A second load of a reply that signed in goes the same way on.
  - *What bounds it.* One reply is decided per sign-in at a time, and replies that arrive
    meanwhile get that decision's answer. With a refused or unanswered reply ending the sign-in,
    one sign-in started can cause at most one question to Steam that does not end in a valid
    reply, and sign-ins started are capped, in all and per source address (Limits). A reply is
    not counted per address, and a made-up reply from the browser that holds a sign-in ends that
    sign-in.
  - *What is logged.* One line per exchange with Steam that failed, with the reason (`timeout`,
    `unreachable`, `status` and its number, or `malformed`). A refusal and a sign-in log nothing,
    and no line holds anything of the reply or of the body of Steam's answer.
  - *Steam's answers.* Steam answers a reply it does not vouch for with `200`, `text/plain` and
    two lines: the namespace and `is_valid:false`. Its answer to a reply it does vouch for is
    read here as OpenID 2.0 states it; every test of this sign-in runs against a fake of Steam,
    and none signs in through Steam itself.
- **World tickets.** `POST /ticket` (`src/worldTicket.ts`) takes `Authorization: Bearer <ID
  token>` and the JSON body `{ "world": "…" }`, the name of the world the player is joining as
  the player's own software authenticated it (`docs/local-play.md` §3, "What the attestation
  names"), and answers `{ "ticket": "…" }`: 32 random bytes as 43 characters of base64url. The
  service keeps the account and that name for 60 seconds under the ticket's SHA-256, and nothing
  else of it. A ticket opens nothing by itself: it says who asked and for which world, and the
  check that redeems it answers for the account. So one is issued whether or not the account
  still owns the game or still exists.
  - *The checks, in order; the first failure answers.* The token (`Authorization: Bearer`):
    signed by a login key with ES256, `iss` this issuer, `exp` in the future, a `sub` of 1 to
    255 characters of visible ASCII and an `aud` that is a string (`401 invalid_token`). The
    body: `application/json`, at most 1024 bytes, exactly `world`, 1 to 512 characters of
    visible ASCII (`0x21` to `0x7E`) (`415`, `413` or `400 invalid_request`). The account's
    limit (`429 rate_limited`, with `Retry-After`). A failure of the service is `500
    server_error`. An error is `{ "error": "<code>" }`. The token is checked before any of the
    body is read. A `sub` holds no space and no line break, so the log line that carries it
    cannot be forged into two.
  - *What the limit counts.* Requests that reached it with a valid token and body; one the
    service failed gives its place back. Whoever holds an account's ID token can draw on that
    account's 10 tickets a minute until the token expires.
  - *Which requests.* Exactly the path `/ticket` under the issuer's `Host`. `OPTIONS` answers a
    browser's preflight (`204`, allowing `POST` with `authorization, content-type`,
    `access-control-max-age: 600`), and any method but `POST` and `OPTIONS` gets `405` with
    `allow: POST, OPTIONS`. Any other spelling of the path, and any other `Host`, is answered as
    every other request is (see Requests).
  - *Who may call.* An ID token of this issuer, whichever registered client it was issued to. The
    route reads no cookie, and every answer can be read from any origin
    (`access-control-allow-origin: *`, `access-control-expose-headers: retry-after,
    www-authenticate`), so the game client's page can call it: the token is the only way in, and
    a page that holds one could send it from anywhere.
  - *One place makes a ticket:* `createTicketIssuer`, which `POST /ticket` and the browser bind's
    redemption share, with its limit of 10 tickets a minute per account across both.
- **World checks.** `POST /world/check` is called by a world's server. It takes no token, and
  nothing identifies its caller. The body is JSON, at most 16 KiB, in exactly one of two forms.
  `world` in both is the calling world's database identity, 64 lower-case hex digits.
  - *A ticket:* `{ "ticket": "…", "names": [ … ], "world": "…" }`, where `names` is the 1 to 16
    names the world answers to. The ticket is spent. When it is unknown, already spent or
    expired, or was issued for a name that is not among `names`, the answer is one fixed `403
    ticket_refused`, and the ticket is gone whichever it was. Otherwise the answer is `{
    "handle", "entitled", "address", "name" }`: the account's handle in that world, whether the
    account owns the game now (read afresh), the request's source address, and the name the
    ticket was issued for. When the handle key file holds more than one key, the answer also has
    `others`: the account's handle in that world under each other key of the file, in the file's
    order, and no handle of another account or world. A world puts what it holds under one of
    them under `handle`, unless it holds more than one row under the account's handles; a world
    that does not read `others` ignores it. Of two presentations of one ticket at once, at most one
    gets that answer and the other the `403`.
  - *A handle:* `{ "handle": "…", "world": "…" }`, a re-check of an account the world already
    knows. The answer is `{ "handle", "entitled", "address" }`, with the handle under the current
    key and never an `others`. A handle that does not open, or is another world's, answers
    `{ "entitled": false, "address" }` and no handle: the world can tell "this is no handle of
    yours" from "this account does not own the game".
  - An account that is gone answers exactly as one that does not own the game, in both forms, so
    the route tells nobody that an account was deleted. An account that cannot be read is `500
    server_error`, never "not entitled". A ticket presented in that request is spent all the same.
  - *The checks, in order; the first failure answers.* `POST` (`405`). The source address is
    known (`400`). The source address's limit, counted before any of the body is read (`429`,
    with `Retry-After`). The body (`415`, `413` or `400 invalid_request`): a malformed body
    spends no ticket. Then the form's own answer; a handle that opens for this world passes its
    own limit first (`429`).
  - *Which requests.* Exactly the path `/world/check`, under the issuer's `Host` or one of its
    two check names, `ipv4.` and `ipv6.` in front of that host (`worldCheckHosts`). A deployment
    gives the first an `A` record alone and the second an `AAAA` record alone, so a world can ask
    over the address family it wants `address` reported in. The check names answer nothing else
    (`421`). No answer carries a CORS header: a page has no business here.
  - *What a caller can learn.* Whoever redeems a ticket states the world's identity itself, so a
    host can state another world's and receive the player's handle there; it tells that host
    something only beside that world's own data (`docs/refactors/account-checks.md` §3.2). It
    receives one handle per handle key, so it also learns how many keys the file holds and their
    `kid`s, a key published and not yet promoted among them; a handle is a pseudonym and grants
    nothing. Whoever holds a handle can ask whether its account owns the game now, and sees `429`
    after 12 answers in an hour, which an invented handle never gets. A handle's length is its
    subject's length plus a constant.
  - *What is logged, by both routes.* One line per ticket issued and one per ticket redeemed,
    with the account and the time, and one per failure of the service, with the account when it
    is known, the time, the step that failed and the error's class name. A refusal logs nothing,
    and neither does an answered handle check, whose caller is anonymous: no caller can write
    lines at will. No line holds a world, a name, a handle, a ticket, an address or an error's
    message.
- **The browser bind.** A page at a friend's server gets a ticket without ever holding a login
  token (`src/bind.ts`; the name rule, `src/bindName.ts`; the design, `docs/local-play.md` §3, "A
  browser binds a friends server it reached by address"). The page posts to `POST /bind`, the
  player signs in and consents on the service's own origin, and the page redeems the code it gets
  back at `POST /bind/redeem`. The sign-in step is called directly, never through the OpenID
  provider: a bind starts no session and issues no ID token, authorization code or refresh token.
  It is served wherever there is a sign-in step.
  - *Which requests.* `/bind`, `/bind/<id>`, `/bind/<id>/steam`, `/bind/<id>/consent` and
    `/bind/redeem` under the issuer's `Host`, `<id>` being 43 base64url characters. Any other
    host, `/bind?x`, `/bind/` and a target over 2,048 characters are not the bind's: they are
    answered as every other request is (`404` or `421`).
  - *The start.* `POST /bind` is a top-level form post (`application/x-www-form-urlencoded`, at
    most 8,192 bytes) of exactly `return`, `db` and `challenge`, each once, and no other field.
    Where the browser sends `Sec-Fetch-Mode` and `Sec-Fetch-Dest` they must be `navigate` and
    `document`: a `fetch` or a frame starts no bind. `return` is the page's own origin, `https:`,
    exactly as the URL parser serializes it (no path, no trailing slash, no written `:443`, lower
    case), and the `Origin` header must equal it; `db` is `[A-Za-z0-9_-]+`, and the name derived
    from the two is at most 512 characters; `challenge` is the SHA-256 of the page's verifier, 43
    base64url characters. On `local-dev` alone `return` may also be `http://localhost[:port]`,
    `http://127.0.0.1[:port]` or `http://[::1][:port]`, named `dns:localhost:<port>/<db>`,
    `ip:127.0.0.1:<port>/<db>` and `ip:[::1]:<port>/<db>` (no port is written as 80).
  - *The host it names.* A domain with at least one label below a suffix of the public suffix
    list's ICANN section (the list's default rule is not applied; its wildcard and exception rules
    are, and the name a wildcard rule stands under is itself a suffix), nothing under `arpa` or
    `onion`, labels of letters, digits and inner hyphens of at most 63, the host at most 253, no
    trailing dot; or an IPv4 address outside the special-purpose blocks (IANA's registry and
    `224.0.0.0/4`); or an IPv6 address inside `2000::/3` and outside the IPv6 registry's blocks.
    Port 0 is refused.
  - *The start's answers.* Accepted: `303` to `/bind/<id>` with the cookie `_bind_<id>`: signed,
    `HttpOnly`, host-only, `SameSite=Lax`, `Path=/bind/<id>`, `Secure` under an `https:` issuer,
    `Max-Age` the 600 s a bind has. It holds `return`, `db`, `challenge`, the expiry and, once
    signed in, the account; until Continue or Cancel the bind is in this cookie, and in memory
    only as *Memory* (below) says. Its signing key is made at each start, so a restart ends the
    binds in progress. Refused: a page of the service's own, with no redirect, no cookie and
    nothing counted: `405` (`Allow: POST`), `415`, `413`, `400` (the request's shape, `db`, `challenge`,
    an unknown source address, and the address page for a `return` it will not name), `403`
    (`Origin`), `429` with `Retry-After` (600 binds started per source address per 600 s; an IPv6
    source counts under its /64) and `503` (20,000 in all per 600 s). These caps are apart from
    the caps on sign-ins started.
  - *The pages.* Each sends the sign-in pages' headers and `Cross-Origin-Opener-Policy:
    same-origin`. `GET /bind/<id>` is the password form on a dev profile (with the Steam link when
    Steam is configured), or `303` to Steam when Steam is the only step; once signed in it is the
    consent page: the server's address as the name carries it (`host:port`), the database, that
    the host will learn the account's id and whether it owns the game, Continue and Cancel.
    `POST /bind/<id>` is the password form's post, taken from the issuer's own origin, with the
    game sign-in's outcomes: wrong `400`, locked `429`, busy `503`, not owned `403` on the
    not-owned page (the bind ends there for that account, nothing is sent to the server, and
    another account may sign in). `GET /bind/<id>/steam?state=...` is Steam's reply, checked by the
    Steam step against this address and a state that is an HMAC of the id; one reply is decided
    per bind at a time, and a refused reply or Steam not answering ends the bind. A second load of
    the same reply, while it is decided or when it is the last that signed the bind in, gets that
    reply's answer. A request that brings another query is decided as a reply of its own, after
    the one in flight: the cookie from before a sign-in is signed in by no reply but the one it
    brings.
  - *The consent.* `POST /bind/<id>/consent` takes `answer=continue` or `cancel`, from the
    issuer's own origin. The bind is spent, the cookie cleared, and the browser sent (`303`) to
    `<return>/bind-return#code=<code>` (43 base64url characters) or
    `<return>/bind-return#error=access_denied`. A second press within 60 s, by the account that
    answered, gets the same address again; no second code is made. Nothing is sent to `return`
    until this answer. A missing, changed or expired cookie, another bind's cookie, a spent bind,
    or a second press by another account signed in to the same bind gets the ended page (`400`).
  - *The redemption.* `POST /bind/redeem` is a form post (`application/x-www-form-urlencoded`, at
    most 1,024 bytes) of exactly `code` and `verifier` (43 to 128 characters of
    `[A-Za-z0-9._~-]`), with the browser's `Origin`. It reads no cookie. It answers
    `200 { "ticket" }` once, when the code is under 60 s old, base64url(SHA-256(verifier)) is the
    bind's challenge and `Origin` is the bind's `return`. The ticket is made then, by the issuer
    `POST /ticket` uses and under its limit per account, for the derived name; it lives 60 s from
    the redemption, and `POST /world/check` answers it for the account that signed in.
  - *The redemption's refusals.* `403 { "error": "code_refused" }` for an unknown, spent or
    expired code, another verifier or another origin: one fixed answer, and the code stays good
    for the right redemption. `429 { "error": "rate_limited" }` with `Retry-After` when the account
    is at its ticket limit (the code stays good until its own expiry). `500
    { "error": "server_error" }` when the service fails (the code is spent). `405`, `415`, `413`
    and `400` carry `{ "error": "method_not_allowed" }` or `{ "error": "invalid_request" }`.
  - *What the page must do.* Start the bind with a navigation under a `Referrer-Policy` that
    discloses its origin (`Origin: null` is refused). Post the start and the redemption as
    `application/x-www-form-urlencoded`; the redemption is then a CORS simple request, with no
    preflight. Only `200`, `429` and that `500` carry `Access-Control-Allow-Origin: <return>`
    (never `*`, no credentials) and `Access-Control-Expose-Headers: retry-after`; every other
    answer, the refusals of the redemption included, carries no CORS header, so the page sees a
    failed request. Every answer of the redemption carries `Cache-Control: no-store` and `Vary:
    Origin`.
  - *Memory.* It holds only that a bind is spent and the account a Steam reply signed in (with
    the SHA-256 of that reply's query), until the bind's expiry, and for a code's 60 s the account,
    the name, `return`, the challenge and the address the browser was sent to. A timer drops each
    a second after its time, whether or not another request comes. The database gets only the
    ticket's record at the redemption. The account is not read after
    the sign-in step: the world's check answers for it, so a password reset between the sign-in
    and Continue does not end a bind.
  - *What is logged.* `account-service: ticket sub=<sub> at=<time>` per ticket, the issuer's line;
    `account-service: bind failed at=<time> error=<class>` when the service fails; and the sign-in
    step's own lines. No line or record holds a return address, database, name, challenge,
    verifier or code.
  - *The page and the gate.* The page a friends server's gate serves starts the bind and redeems
    the code (`client/src/net/bindTicket.ts`). The gate serves `/bind-return` and sets the content
    security and referrer policies under which both requests work
    (`desktop/electron/src/hostGate.ts`; `docs/local-play.md` §3).
  - *Not built.* The gate's door relays nothing of a bind.
  - *The snapshots.* The name rule reads two, refreshed with a release. A suffix the first lacks
    is refused; a block the second lacks is signed until the refresh.
    - `src/publicSuffixes.ts` holds the ICANN section of
      `https://publicsuffix.org/list/public_suffix_list.dat` as published (VERSION
      2026-12-23_14-22-00_UTC, fetched 2027-01-01, 6,953 rules) and keeps the list's MPL-2.0
      notice. To refresh: fetch the list from that address; take the lines between
      `// ===BEGIN ICANN DOMAINS===` and `// ===END ICANN DOMAINS===`; drop comment lines (`//`)
      and blank lines; replace the rules of `PUBLIC_SUFFIX_RULES` with them in the list's order;
      set `PUBLIC_SUFFIX_VERSION` to the list's `// VERSION:` value and `PUBLIC_SUFFIX_FETCHED`
      to the day; run `just account-test`.
    - `SPECIAL_PURPOSE_BLOCKS` in `src/bindName.ts` holds every block of
      `https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry-1.csv`
      and
      `https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry-1.csv`
      (fetched 2027-01-01), plus `224.0.0.0/4`. To refresh: fetch both files; the blocks are the
      first column (one IPv4 row holds two); keep `224.0.0.0/4`; set `fetched`. The IPv4 blocks
      must stay inside the list of `desktop/electron/src/acme.ts` (a test holds that), so a new
      IPv4 block is added there too.
  - *The shared table.* `src/bindName.vectors.json` (192 rows) is the table both name rules are
    held to, read by `src/bindName.test.ts` and `client/src/net/worldTicket.test.ts`.
- **Handles.** A handle (`src/worldHandle.ts`) is the account's subject and one world's database
  identity, encrypted so that only the service reads them; a world keeps it in place of the
  account. It is `<kid>.<base64url>`: the handle key's `kid`, then the tag and ciphertext of
  AES-SIV (RFC 5297, a 64-byte key, Node's own `aes-256-siv`) over the identity's 32 bytes
  followed by the subject. The encryption is deterministic, so one account in one world has one
  handle under one key, another world or account has another, and the service keeps no table of
  who joined which world. The first handle key seals; every key in the file opens, and what a
  handle under any other key holds is answered sealed under the first. A redeemed ticket's answer
  also lists the account's handle in that world under each other key (`otherHandles`). Only the
  one spelling the service writes opens.
- **Source address.** `address` in an answer, and the address a limit counts (a world check's,
  a Steam ticket exchange's, the sign-in's (sign-ins started and password attempts) and the
  bind's starts), is the address at the other end of the request's socket. When that address is inside `MR_ACCOUNT_TRUSTED_PROXY`
  (the reverse proxy in front), it is instead the last address in the request's
  `X-Forwarded-For`, the one that proxy wrote; from anyone else the header is not read
  (`createSourceAddress` in `src/rateLimit.ts`). A trusted proxy that wrote no address leaves
  the source unknown, and the check, the exchange, an authorization request, a post of the
  password form or a bind's start answers `400`: the proxy's own address is never given as a caller's. A
  deployment behind a proxy that is not in the setting counts every caller under the proxy's
  address, so they share one limit; for the sign-in that is one address's share of the sign-ins
  started and of the password hashes for everyone. An address is written in one spelling: dotted IPv4, IPv6 in lower case with its
  longest run of zeros compressed, and an IPv4-mapped IPv6 address as IPv4.
- **Clients.** A client is a stored record: a client id and one redirect address, written by the
  admin command. Whatever else a record holds, the provider treats the client as public (no
  secret), with exactly that redirect address, the code and refresh grants, the Steam ticket
  grant when Steam is configured, and ES256 ID tokens. The token endpoint answers cross-origin
  requests from the redirect address's origin only. A game module accepts a token by its `aud`,
  so the game client's id is the audience the module allows (`monster-realm`).
- **Accounts.** A dev account is an email, an argon2id password hash (19 MiB, two passes; Node's
  built-in `crypto.argon2`) and an entitlement flag, stored under the email in lower case after
  Unicode NFKC normalisation. Passwords are generated by the admin command, 24 characters, printed
  once; the service never stores or takes one.
- **Limits.** Five wrong passwords for one email from one source address within ten minutes lock
  that email for that address, the right password included; one attempt comes back as each
  failure turns ten minutes old. The same email from another address is still checked, so
  failures elsewhere do not lock an account's owner out; failures behind the address the owner
  shares do. An email with no account locks the same way, and an attempt that ends in an internal
  error counts as a failure. Across addresses, guesses at one account are bounded by the hash
  ceiling alone; a password is 144 random bits (Accounts), so guessing is no way in. A failure is
  counted only for an attempt let through to the hash, so the rate of hashing bounds how many
  emails and addresses the lock holds. At most four password
  hashes run at once, at most two of them for one source address (more attempts are told the
  service is busy), because hashing shares its threads with token signing; two addresses together
  can hold all four. At most 20,000 sign-ins can be started per ten minutes, at most 600 of them
  from one source address, and a request target is at most 2048 characters (`414` past it);
  together they bound the sign-in records anonymous callers can leave in the store at about
  100 MB, about 3 MB of it one address's. An authorization request past its address's share is
  answered `429` with `Retry-After`, one past the cap `503`, and one whose source address is
  unknown `400`; none of the three is counted, and everything else keeps answering. The form's
  page, a post refused before its password is checked, and Steam's reply to a browser sign-in are
  not counted per address. The lock, the hash ceilings and the caps live in the process, so a
  restart clears them. They bound one address: a flood from many addresses (the holder of an IPv6
  /48 has 65,536 /64s, each one address to a limit) can still hold the busy answer or the 503 for
  as long as it lasts. A Steam ticket exchange has both of its own
  limits (Steam ticket sign-in): 60 in any minute per source address and 30 in any hour per
  SteamID, each holding at most 1,000,000 keys and refusing a new one past that. An account gets
  at most 10 tickets in any minute. The count is of requests that reached it with a valid token
  and body; one the service failed does not count. It lives in the process too, so each instance
  counts alone. A source address gets at most 120 world checks in any minute,
  whatever their bodies and answers; and one account in one world is checked by handle from one
  source address at most 12 times in any hour, so a caller who harvested handles cannot use up
  what the player's own world may ask. A limit counts an IPv6 source under its /64. A handle
  check the service failed keeps its place in that count, so nobody can turn an outage into
  unbounded questions about one account. Anyone can make keys in the two world-check limits, so each
  holds a bounded number at once: 1,000,000 source addresses and 250,000 account, world and
  source triples. Past its bound a limit refuses every key it does not already hold (`429`)
  until old hits die, so a flood from that many sources refuses new callers for as long as it
  lasts. These numbers are this build's own; a world that re-checks its players sizes its bursts
  against them (`docs/refactors/account-checks.md` §5.1). The browser bind has caps of its own on
  binds started, apart from the sign-ins': 600 per source address and 20,000 in all per 600 s; its
  redemptions draw on the account's 10 tickets a minute.
- **Keys.** ES256 (P-256) signing keys, each with a `kid`. The first key in the file signs; the
  public half of every key is published at `/jwks`. `src/keys.ts` loads them from a JSON key file,
  `{ "profile": "<profile>", "keys": [ <private JWK>, … ] }`, marked with the profile it was made
  for and refused by any other profile. A generated `kid` is the key's RFC 7638 thumbprint.
- **Handle keys.** A handle key is 64 random bytes with a `kid`, held in a handle key file of the
  login key file's form: `{ "profile": "<profile>", "keys": [ { "kty": "oct", "kid": …, "k": … },
  … ] }`, marked with its profile, the first key sealing. A handle key is never taken out for
  another: without the key that sealed its handles, every account has another handle in every
  world, and a world takes an account it knows for one it has never seen, with the character it
  keeps out of reach. A first key put in front of the keys the file holds is a rotation (Key
  rotation). So only `local-dev` makes the file when it is absent; any other profile refuses to
  start without it, and a key that has sealed handles stays in the file for as long as a world
  may hold one.
- **Storage.** One SQLite file, opened with Node's built-in `node:sqlite`.
  `src/store/sqliteAdapter.ts` is the provider's storage adapter and the only module that touches
  the database. An expired record is not found. A consumed record is still found, carrying
  `consumed`: that mark is how the provider recognises a replayed code or refresh token and revokes
  its grant. Expired records are deleted once a minute. A code, an access token and a refresh
  token are each stored under the SHA-256 of their value, so a copy of the database holds none
  that can be presented; accounts, clients, grants and the sign-in step's records are stored under
  their own ids. A world ticket is stored under the SHA-256 of its text too, for its 60 seconds,
  and is taken out by one statement that deletes the record and returns it (`take`), so no two
  presentations are both given it. A browser bind writes nothing here but its ticket's record.
- **No build step.** Node runs the TypeScript sources directly (`node src/server.ts`), so the
  sources use only syntax Node can strip (`erasableSyntaxOnly` in `tsconfig.json`) and relative
  imports name the `.ts` file.

## Profiles

`MR_ACCOUNT_PROFILE` selects one; there is no default.

| Profile | Issuer | Sign-in method | Steam app | Signing keys | Handle keys | Data directory |
|---|---|---|---|---|---|---|
| `local-dev` | `http://localhost:4455` | `dev-password` | none, or `480` | a key file, generated on the first start | `handle-keys.json` beside the key file, generated on the first start | `account-service/.data` (ignored by git) unless set |
| `hosted-dev` | `https://auth.monster-realm.spookyowltech.com` | `dev-password` | none, or `480` | a key file the operator provides, with no access for group or others | `handle-keys.json` beside the key file, provided by the operator under the same rules | set by the operator |
| `production` | `MR_ACCOUNT_ISSUER` | `steam` | none, or the game's own (never `480`) | an external signer | the file `MR_ACCOUNT_HANDLE_KEY_FILE` names | set by the operator |

The `production` profile loads and checks its settings and then refuses to start: this build holds
no external signer. Each dev issuer has its own keys.

The browser bind is served on every profile that has a sign-in step. Only `local-dev` takes a
loopback `return`.

## Steam

Every player must own the game on Steam (`docs/DECISIONS.md`, "Every player must own the game on
Steam, for now"). This section is what the service can ask Steam and how it decides. The Steam
ticket sign-in and the Steam browser sign-in (Design) both use it.

- **Which app.** `MR_STEAM_APP_ID` configures Steam for a profile: the loaded configuration then
  carries `steam: { appId }`, and a dev profile keeps its password sign-in beside it. A dev
  profile takes only `480`, Valve's development app (Spacewar), which every Steam account can
  run: it proves a Steam sign-in and never ownership of the game, and a dev deployment can never
  act for the game's own app. `production` takes the game's own app id and never `480`.
- **Keys.** `src/steam/webApi.ts` is the only reader of a Steam key, and reads it from the
  environment as an own entry: the publisher key (`MR_STEAM_PUBLISHER_KEY`) on `production`, the
  optional ordinary Web API key (`MR_STEAM_WEB_API_KEY`) on a dev profile. The loaded
  configuration holds no key. A key is 1 to 256 characters of visible ASCII. The client refuses to
  be built without `MR_STEAM_APP_ID`, on `production` without the publisher key, and for an app
  that is not the profile's (anything but `480` on a dev profile, `480` on `production`); loading
  the configuration alone requires no Steam setting. The service builds the client when it
  starts with `MR_STEAM_APP_ID` set, so what the client refuses refuses the start. A dev profile
  with `480` and no key starts and offers the Steam ticket sign-in, which then answers `503` to
  every well-formed ticket and sends Steam nothing. Steam's OpenID exchange carries no key: on a
  dev profile the browser sign-in needs none, and on `production` the ownership check after it
  uses the publisher key.
- **The client.** `createSteamWebApi` makes one client for the profile: the partner host
  `https://partner.steam-api.com` with the publisher key on `production`, the public host
  `https://api.steampowered.com` with the ordinary key on a dev profile. The key travels in the
  `x-webapi-key` request header and in no request target. Each call is one `GET` with a
  five-second limit on the whole exchange and is never retried. A refusal would not change, and
  the partner host rate-limits an address that keeps sending refused requests; a failure of
  Steam's is the player's to retry by signing in again, so an outage costs this address one
  request per attempt. A redirect is not followed, because the followed request would carry the
  key to another host. At most 64 KiB of an answer
  is read. Anything that subscribes to Node's `undici` diagnostics channel sees request headers,
  the key among them.
- **`authenticateTicket(ticket, identity)`** asks
  `ISteamUserAuth/AuthenticateUserTicket/v1/?appid=…&ticket=…&identity=…`. The ticket is the hex
  of what `GetAuthTicketForWebApi(identity)` returned, at most 2560 bytes; anything else is
  rejected without a request. The identity is 1 to 128 letters, digits, dots, underscores, colons
  and hyphens, and is always sent: Steam authenticates a ticket made for any identity when the
  parameter is absent, and App ID 480 is shared by every developer. A call with any other
  identity is a fault of the caller's and rejects with a `TypeError`, sending nothing. The answer is one of:
  `authenticated` with the SteamID; `rejected` (Steam answered with an `error` member: not a
  valid ticket, made for another identity or for another app); `failed`. A ticket authenticates
  again for as long as it lives, so whoever captures one can present it.
- **`checkAppOwnership(steamId)`** asks `ISteamUser/CheckAppOwnership/v4/?appid=…&steamid=…`. Only
  `production` can: on a dev profile it sends nothing and answers `failed`, because only the
  publisher key of the app itself may ask. The answer is `answered` with the four members the
  rule reads, or `failed`. An answer whose `result` is anything but `OK` says nothing and is
  `failed`. Otherwise an answer whose `ownsapp` is `false` is reported as one fixed "does not own
  it" value whatever else it holds, and an answer whose `ownsapp` is `true` needs boolean
  `permanent` and `sitelicense` and a digit-string `ownersteamid`.
- **Failures.** `failed` carries a `SteamApiError` with a reason: `timeout`, `unreachable`,
  `status` (with the status number), `malformed` (a `200` whose body is not the expected JSON) or
  `unconfigured` (this profile has no key for the call; nothing was sent). The error holds
  nothing Steam sent but the status number: its message is fixed by the reason and it has no
  cause. One line is logged per failed exchange, naming the call, the reason and the status
  number; a success, a rejected ticket and `unconfigured` log nothing, so a caller cannot write
  lines at will. No line holds a key, a ticket, a request target or anything of Steam's answer
  but the status number.
- **The rule.** `entitled(ownership, steamId)` in `src/steam/ownership.ts`: a player owns the game
  only with `ownsapp` true, `permanent` true, `sitelicense` false and `ownersteamid` equal to
  their own SteamID. A Family Sharing borrower, a free weekend and a PC café do not count.
- **The decision.** `steamEntitlementSource` decides one player for one profile. Our own
  deny-list is read first on every profile: a denied SteamID is not entitled whatever Steam or a
  flag says, and is asked about nowhere else. After it, a dev profile reads only the admin flag
  on `steam:<steamid64>` (an account with no flag is not entitled) and never asks Steam;
  `production` asks Steam, applies the rule, and never reads a flag. The answer is entitled, or
  not entitled with a reason: `denied`, `not-owned`, or `unavailable` when Steam failed to
  answer, which carries the client's error. All three mean no token; `unavailable` says nothing
  was learnt about what the player owns. A ban reaches a player at their next issuance: one that
  lands while a decision is waiting on Steam does not change that decision.
- **Records.** `src/denyList.ts` keeps both things the store holds about a SteamID, each a record
  under the SteamID with no expiry: the deny-list (`denyList`) and the dev flag
  (`steamAccounts`). Only the admin command writes them.
- **SteamIDs.** A SteamID is the 17 digits of a SteamID64, and a Steam player's subject is
  `steam:<steamid64>`; `parseSteamId`, `steamSubject` and `steamIdOfSubject` are the one place
  that form is written and read.

### What Steam answers

Valve documents both calls on the partner site (`partner.steamgames.com/doc/webapi/ISteamUserAuth`
and `/ISteamUser`, `/doc/webapi_overview/auth` for keys, `/doc/webapi_overview/responses` for
status codes), read on 2026-11-26:

- `AuthenticateUserTicket` v1 takes `key`, `appid`, `ticket` and `identity` ("only tickets created
  with that parameter will successfully authenticate"), needs a publisher key on the partner
  host, and is "also available for games servers via the `https://api.steampowered.com/` domain
  using a Web API user authentication key", rate limited. It returns "the user's 64-bit SteamID
  if the user's ticket is valid". No response or error body is documented.
- `CheckAppOwnership` v4 takes `key`, `steamid` and `appid`, and needs the publisher key that owns
  the app. Its documented response fields are `ownsapp`, `permanent` ("not true for ownership via
  Family Sharing, free weekends or PC Café program"), `timestamp`, `timeexpires`, `ownersteamid`
  ("the true owner if user is accessing this app via Family Sharing; otherwise … the same steamID
  passed in"), `sitelicense` and `usercanceled`. The service reads `ownsapp`, `permanent`,
  `sitelicense` and `ownersteamid`. The object that wraps them (`appownership`) and its `result`
  member are not in the documentation: the service expects them as the API is known to answer,
  and fails closed (nobody entitled) if production's first live answer differs.
- The key "can be provided either as a standard parameter or by setting the 'x-webapi-key'
  request header value". A `401` or `403` means "access is denied, retrying will not help", and
  on the partner host a `403` brings "strict rate limits for the connecting IP".

A live `AuthenticateUserTicket` run on 2026-11-26, as App ID 480 on the public host with the
operator's ordinary Web API key and a ticket of 234 bytes from
`GetAuthTicketForWebApi("monster-realm-account")` (steamworks.js 0.4.0 beside the Steam client on
the operator's Windows host):

| Request | Steam answers |
|---|---|
| key in `x-webapi-key`, the ticket's identity | `200`, `{"response":{"params":{"result":"OK","steamid":"<17 digits>","ownersteamid":"<17 digits>","vacbanned":false,"publisherbanned":false}}}` |
| key as the `key` parameter | the same |
| the same ticket a second time | the same |
| another `identity` | `200`, `{"response":{"error":{"errorcode":105,"errordesc":"Identity parameter did not match"}}}` |
| no `identity` parameter | `200`, authenticated |
| a hex ticket Steam never issued, or one that is not hex | `200`, `{"response":{"error":{"errorcode":3,"errordesc":"Invalid parameter"}}}` |
| another `appid` | `200`, `{"response":{"error":{"errorcode":102,"errordesc":"Ticket for other app"}}}` |
| no key | `400`, an HTML page |

Through the service's own client on `local-dev` (`createSteamWebApi`, default origin) such a
ticket is `authenticated`, written in lower or upper case; another identity and an unknown ticket
are `rejected`,
`checkAppOwnership` is `unconfigured` with nothing sent, and nothing is logged. `vacbanned` and
`publisherbanned` are not read. `CheckAppOwnership` has no live answer yet: only the publisher key
of the game's own app may call it.

### The Steam fake

`account-service/test-util/steamStub.ts` is a local fake of the two calls, answering with the
shapes above; every test that needs Steam uses it, and no test reaches Steam. It serves only the
two exact paths, takes one key, issues tickets bound to a SteamID and an identity, answers
ownership per SteamID, records every request, and can be told to answer the next request with any
status, any body, a redirect, nothing at all, a body that never ends or a closed connection. It
does not fake Steam's OpenID sign-in.

`just desktop-e2e electron e2e/steam.spec.ts` runs the desktop shell's sign-in against it
(`desktop/e2e/steam.spec.ts`, `desktop/e2e/steamRig.ts`; Electron only). The rig starts its own
`spacetimedb-standalone` on `127.0.0.1:14319` with the module built `--no-default-features
--features dev_issuers` (it enforces ownership and trusts the dev issuer), this service in the
`local-dev` profile on `http://localhost:4455` with the fake as its Steam
(`desktop/e2e/steamIssuer.mjs`), and the app with a stand-in `steamworks.js`
(`desktop/e2e/steamFake.cjs`), which the e2e driver preloads with `-r` and which reads the control
file `MR_E2E_STEAM` names. Ports 14319 and 4455 must be free: the spec refuses to start beside
whatever holds them.

### The desktop shell's sign-in

The Electron app signs its player in to the official server from its main process
(`desktop/electron/src/steam.ts`, `steamTicket.ts`); the page asks for the token and never holds a
Steam ticket. The same sign-in gets the page of any other world that world's one-use ticket ("The
desktop shell's world tickets", below). The Tauri app has no such sign-in. It exists only in a
build that names an official server or an account service for worlds ("The desktop build's
settings").

- **The ticket.** The main process asks `steamworks.js` for
  `getAuthTicketForWebApi('monster-realm-account', 20)`, the identity this service names to Steam.
  When it holds no Steam client it connects first, so a Steam started after the app is found; only
  the app's start hooks the overlay.
- **The exchange.** One `POST <issuer>/token`, a form of `grant_type`
  `urn:monster-realm:steam-ticket`, `client_id` and `steam_ticket` (hex). No redirect is followed
  and the request is given up after 15 s. A `200` with a JWT-shaped `id_token` of at most 8192
  characters and a whole-number `expires_in` from 600 to 86,400 is a token; a `400`
  `invalid_grant` is a refusal; anything else is no usable answer (a `429`'s `Retry-After` of 1 to
  3600 s is kept). An answer is read no further than 16,384 bytes. The ticket is cancelled once
  its exchange has settled.
- **The session.** One sign-in runs at a time and is given up after 25 s. The token is held in the
  main process's memory alone, never on disk; it stays after the official window closes, until it
  expires or the app ends. It is answered while more than 30 s of its life are left, whatever a
  later sign-in said.
- **Holds.** A refusal is held for 150 s: a refused exchange counts against the 30 an hour this
  service allows a SteamID. No usable answer is held for 1 s, doubling to 300 s (to 30 s when
  nothing answered at all), or for the `Retry-After` given. Steam giving no ticket is not held.
- **Renewal.** While the official window is open, one timer asks for a fresh ticket and token 300 s
  before the held token expires (55 minutes after issue for this service's 3600 s tokens), and
  again when a failure's hold ends (10 s after Steam gave no ticket) while the held token is live.
  Each ask by the page sets the timer again from the clock, so a machine that slept is caught up at
  the page's next ask, and a token that died meanwhile is replaced by a new sign-in at that ask.
- **What is logged.** On stderr, `account sign-in: refused` and `account sign-in: unavailable`,
  the second with the status or `(no answer in time)` where there is one. Never a ticket or a
  token.
- **The page.** `__MR_SHELL_HOST__.accountToken()` (`gamePreload.ts`, `bridgeHandlers.ts`
  `accountTokenHandler`) answers `{kind:'token', token}`, or a `kind` of `steam-not-running`,
  `refused`, `unavailable` or `none`. Only the main frame of the game window gets a token, and only
  while the world it shows is the official one, checked before and after the wait; every other
  caller gets `none` and causes no sign-in.
- **What the player sees.** Each connection attempt asks the verb, with no prompt. The sign-in
  screen shows why a sign-in failed and offers a button that asks again; a refusal also raises the
  not-owned screen (`client/src/net/credentialDecision.ts`, `client/src/main.ts`
  `onSignInFailed`). A desktop page on the official server never joins anonymously.

Known limits:

- A token the server stops accepting while its life is not over is retried on the reconnect ladder
  until it expires; nothing asks Steam earlier.
- A release build is not refused a loopback issuer or a `ws://` loopback server, which the e2e
  build needs; release packaging owns that check.

**Not run against Steam.** The shell's sign-in has been run against the Steam fake only; no run as
App ID 480 on the operator's Windows host has been made with the shell. Such a run needs the
Electron app built on that host with the four settings below, Steam running there, this service
started with `MR_STEAM_APP_ID=480` and the Web API key, and an enforcing server. It would show
what the e2e does not: that the ticket `steamworks.js` really gets is one Steam's
`AuthenticateUserTicket` accepts for the identity `monster-realm-account`.

### The desktop shell's world tickets

A single-player world or a friends server checks an account from a one-use ticket ("World
tickets", above). In an Electron build that names an account service for worlds, the main process
gets that ticket for the page (`desktop/electron/src/bridgeHandlers.ts` `worldTicketHandler`,
`steamTicket.ts` `requestWorldTicket`). The Tauri app has no such verb, and neither has an Electron
build that names no such service: their pages join as a client with no ticket source does.

- **The verb.** `__MR_SHELL_HOST__.worldTicket()` takes no argument and answers `{kind:'ticket',
  ticket}`, or a `kind` of `steam-not-running`, `refused`, `unavailable` or `none`. The page never
  holds the ID token, and its content security policy does not name the account service.
- **The name is the shell's.** The main process works it out from what it opened the window on
  (`worldTicketName`), and nothing the page sends reaches the request:

  | The window | The name asked under |
  |---|---|
  | An invite with a fingerprint (the window's session takes that certificate key and no other) | `spki:<fingerprint>/<db>`, never the address |
  | A world this shell hosts from its list, which has a certificate | `spki:<its certificate's fingerprint>/<db>`, the name the shell told that world |
  | A `wss:` address with no fingerprint | `dns:<host>:<port>/<db>` or `ip:<address>:<port>/<db>`, as a browser page names it (`worldNameFor`) |
  | A `ws:` address, a hosted world with no certificate, a world named by `--mr-world`, the official server | none: `none` is answered, nobody is signed in and no request is sent |

  A pinned server is vouched for by its pin alone. A ticket that named the address of an invite
  carrying somebody else's fingerprint could be passed on to the world that really is at that
  address; under the `spki:` name only the holder of that key can have it redeemed.
- **Who is answered.** The main frame of the game window, and only while the window it asked from
  is still the open one: that is checked again after each wait, and a ticket that arrives for a
  window that has gone is answered to nobody. Every other caller gets `none`.
- **The request.** One `POST <issuer>/ticket` with the session's ID token as its bearer credential
  and `{"world": "<name>"}` as its body. No redirect is followed, the request is given up after
  15 s and an answer is read no further than 16,384 bytes. A `200` with a ticket of 43 base64url
  characters is a ticket; a `401` means the service does not take the token; anything else is no
  usable answer. The token is sent to that address and to no other.
- **The sign-in.** The session above: its one sign-in at a time, its holds and its token. For a
  window that is not the official one nothing keeps the token fresh: it is asked for when a ticket
  is, and the session stops renewing it once it has answered. A ticket for a world this shell
  hosts first waits until the telling of that world's name has settled, however it went, and for
  10 s at most (`namingReady`); a world that was not told refuses the ticket, which is spent.
- **One at a time, and held.** One answer is in flight per window; every call made meanwhile gets
  it. A request that gave no ticket is not repeated for the `Retry-After` of a `429`, else for
  2 s: until then every call is answered `unavailable` with nothing asked, and of two such waits
  the one that ends later stands. A token the service did not take is dropped, so the next ask
  signs in again, at most once in 150 s.
- **What is logged.** Nothing more than the sign-in logs. Never a ticket, a token or a world's name.
- **What the player sees.** The page asks at its first contact with a world that does not know it,
  with no prompt (`client/src/net/worldTicket.ts` `createShellTicketSource`). A ticket goes to the
  world's `check_account`. `unavailable` raises the world's gate saying the account service cannot
  be reached, and `steam-not-running` or `refused` the gate saying the account check failed; each
  has a row that asks again, and no `join_game` is sent meanwhile. `none` sends the join a client
  with no ticket source sends, at every later connection too until an ask raises a gate; a join
  the world refuses is shown on the world's gate, whose row asks again.

Known limits:

- The gate's line does not say that Steam is not running, or that the sign-in was refused.
- A link that drops while the page's first ask is still unanswered leaves the sign-in gate up at
  the next connection, whose row asks again.
- The build cannot check that the account service it names for worlds is the one the embedded
  module asks: whoever builds it must name that one.
- Two worlds at one host and port whose addresses differ only in their path have one `dns:` or
  `ip:` name, as in a browser.
- A token the service refuses for a world's ticket after the player has gone on to the official
  server is dropped all the same: nothing renews it until the official page next asks for the
  account token, which signs in again.

**Not run end to end.** The e2e (`desktop/e2e/steam.spec.ts`, against the Steam fake and the
`local-dev` service) runs as far as the ticket: a pinned window's page is answered a ticket from
one `POST /ticket`, and the service redeems it under `spki:<fingerprint>/<db>` and not under the
address. No run has a world redeem a ticket the shell got (`check_account`): a module refuses a
check address on loopback, so no local service can be the one a world asks. For a world the shell
hosts, and for a `wss:` address with no fingerprint, only unit tests of the name, the handler and
the wait (`bridgeHandlers.test.ts`) run. No test runs the main process's own part for a hosted
world (`main.ts`: reading its certificate's fingerprint for the window, and noting the telling
that is under way) or checks that the main process hands the handler its session's `release`, and
none calls the verb's channel from a frame other than the game page's. No
run against Steam itself has been made.

### The desktop build's settings

`desktop/electron/build.mjs` reads these when it builds the Electron app and writes them into the
main-process bundle. No page, client bundle or run-time setting supplies any of them.

| Build setting | What it is | Refused |
|---|---|---|
| `MR_OFFICIAL_URI` | The official server's websocket address. | Anything but `wss://`, or `ws://` on `localhost` or a `127.x.x.x` address (`official_document`, `desktop/shell-core/src/lib.rs`). |
| `MR_OFFICIAL_DB` | Its database. | Anything but letters, digits, `_` and `-`. |
| `MR_OFFICIAL_ISSUER` | The account service's origin. | Anything but an origin exactly as a URL parser writes it, `https://`, or `http://` on `localhost` or `127.0.0.1`; port 0. |
| `MR_OFFICIAL_CLIENT_ID` | The client id the Steam ticket grant is asked with. | Anything but 1 to 64 letters, digits, `.`, `_` and `-`. |
| `MR_WORLD_ISSUER` | The origin of the account service that issues world tickets: the one the embedded module asks about an account. | As `MR_OFFICIAL_ISSUER`. |
| `MR_WORLD_CLIENT_ID` | The client id the Steam ticket grant is asked with there. | As `MR_OFFICIAL_CLIENT_ID`. |

A build takes the four `MR_OFFICIAL_*` settings or none of them, and the two `MR_WORLD_*` settings
or neither: one given part of a group is refused. A build that names both groups must give the same
issuer and client id in each, because the app holds one sign-in. A build that names no official
server offers no official-server entry in the launcher; one that names no account service for
worlds offers no page a world ticket. No official server is deployed, so no release build names
one; `just desktop-e2e` names its own loopback one (database `mr-desktop-e2e-official`, client id
`monster-realm`), and names the same service for worlds only for the world-ticket tests, in a
second build of the app's bundles: the module it embeds asks another service, so a world of the
other specs would raise its gate.

## Settings

A setting that is unset or empty takes its default, if it has one. A set value is taken exactly
as written. These are the service's; the desktop app's build settings are in section "Steam", "The
desktop build's settings".

| Setting | Meaning |
|---|---|
| `MR_ACCOUNT_PROFILE` | `local-dev`, `hosted-dev` or `production`. Required. |
| `MR_ACCOUNT_ISSUER` | The production issuer: a bare `https:` origin in the exact form a token carries it (lower case; no user, path, query, fragment, default port or trailing slash), on a DNS name that is neither local nor a dev issuer's host or under it. Required by `production`; refused by the dev profiles, whose issuers are fixed. |
| `MR_ACCOUNT_SIGN_IN` | The sign-in method. Each profile accepts only its own (table above). |
| `MR_ACCOUNT_DATA_DIR` | The directory that holds `account.sqlite`. An absolute, normalised path. Required by `hosted-dev` and `production`. |
| `MR_ACCOUNT_KEY_FILE` | The key file; by default `keys.json` in the data directory. An absolute, normalised path. Refused by `production`. |
| `MR_ACCOUNT_HANDLE_KEY_FILE` | The handle key file; on a dev profile, by default `handle-keys.json` in the key file's directory. An absolute, normalised path. Required by `production`. |
| `MR_ACCOUNT_TRUSTED_PROXY` | The reverse proxy in front: a comma-separated list, with no space, of 1 to 16 IP addresses and CIDR blocks. A request from inside one has the source address the proxy wrote (see Source address). Unset: no proxy is trusted. |
| `MR_ACCOUNT_HOST` | The address to listen on: an IP address or `localhost`. Default `127.0.0.1`. |
| `MR_ACCOUNT_PORT` | The port to listen on, 0 to 65535 (0 lets the system choose). Default 4455. |
| `MR_STEAM_APP_ID` | The Steam app the profile checks players against. A dev profile takes exactly `480`; `production` takes the game's app id, a decimal number from 1 to 4294967295 that is not `480`. Unset: Steam is not configured. |
| `MR_STEAM_WEB_API_KEY` | A dev profile's ordinary Steam Web API key, for checking a real ticket under App ID 480: 1 to 256 characters of visible ASCII. Optional, and taken only with `MR_STEAM_APP_ID`; without it no ticket can be checked. Refused by `production`. |
| `MR_STEAM_PUBLISHER_KEY` | The publisher Web API key of the game's app. `production` only; refused by the dev profiles. |

The service refuses to start, naming the setting on stderr and exiting 1, when:

- `production` is given the dev sign-in method, a key file, an `http:` issuer, or an issuer on a dev
  issuer's host;
- a dev profile is given `MR_ACCOUNT_ISSUER`, `MR_STEAM_PUBLISHER_KEY`, an `MR_STEAM_APP_ID` that
  is not exactly `480`, or `MR_STEAM_WEB_API_KEY` without `MR_STEAM_APP_ID`;
- `production` is given `MR_STEAM_WEB_API_KEY`, or an `MR_STEAM_APP_ID` that is `480` or not an
  app id;
- `MR_STEAM_APP_ID` is set and the profile's Steam key is not 1 to 256 characters of visible
  ASCII, or `production` has `MR_STEAM_APP_ID` and no `MR_STEAM_PUBLISHER_KEY`;
- a key file is missing (except on `local-dev`), not a regular file, larger than 64 KiB,
  malformed, marked for another profile, holds anything but P-256 private keys with distinct
  `kid`s, or, on `hosted-dev`, grants group or others any access;
- `production` has no `MR_ACCOUNT_HANDLE_KEY_FILE`, or names a path with no file; `hosted-dev`
  has no handle key file; `MR_ACCOUNT_HANDLE_KEY_FILE` names the key file or the database; the
  handle key path is a link that points at nothing; or a handle key file breaks any of the key
  file's rules of form or holds anything but 64-byte `oct` keys with distinct `kid`s and
  distinct bytes (the refusal names `MR_ACCOUNT_HANDLE_KEY_FILE`);
- `MR_ACCOUNT_TRUSTED_PROXY` holds a space, an empty entry, a name, an address with a zone, an
  IPv4-mapped IPv6 address or block (an IPv4 proxy is written as IPv4), a prefix length out of
  range or more than 16 entries;
- any other name beginning `MR_ACCOUNT_` or `MR_STEAM_`, in any letter case and with or without a
  space around it, is set: a misspelt setting never falls back to a default, and a Steam key
  under another spelling is never taken for no key.

A refusal never repeats a setting's value. A refused configuration, Steam key or key file leaves
nothing written.

## Running it

- `just account-dev` runs the `local-dev` profile: it serves
  `http://localhost:4455/.well-known/openid-configuration` and `http://localhost:4455/jwks`, and
  prints one line naming the profile, the issuer, the address bound and the `kid`s. The first start
  writes `account-service/.data/keys.json` (mode 0600) and `account.sqlite` (0600) in a 0700
  directory; later starts reuse them. A request must name the issuer's host, so
  `http://127.0.0.1:4455` answers `421`.
- The admin command runs from `account-service/` with the service's own settings, against the same
  database, while the service runs or not:

  ```sh
  cd account-service
  MR_ACCOUNT_PROFILE=local-dev node src/admin/cli.ts set-client monster-realm http://localhost:5290/
  MR_ACCOUNT_PROFILE=local-dev node src/admin/cli.ts create-account you@example.com
  ```

  A sign-in needs both: the game client's id with the exact address it returns to (the dev client
  is served at `http://localhost:5290/`), and an account. Each command prints `name=value` lines;
  `create-account` prints the account's generated `password=` once.
- The Steam ticket sign-in on a dev profile needs `MR_STEAM_APP_ID=480` and the Web API key in the
  service's environment (`just account-dev` passes its caller's environment on; the compose
  recipe in `ops/auth/` passes no `MR_STEAM_*` setting, so a containerised service has no Steam
  sign-in), a registered client, and the Steam account's flag set (below). An exchange is then:

  ```sh
  curl -sS http://localhost:4455/token \
    -d grant_type=urn:monster-realm:steam-ticket -d client_id=monster-realm -d steam_ticket=<hex>
  ```

- The Steam browser sign-in on a dev profile needs `MR_STEAM_APP_ID=480` in the service's
  environment, no key, and the Steam account's flag set (below). The sign-in page then holds a
  "Sign in through Steam" link under the form.
- A Steam account's entitlement on a dev profile, and a ban:

  ```sh
  MR_ACCOUNT_PROFILE=local-dev node src/admin/cli.ts set-entitlement steam:<steamid64> entitled
  MR_ACCOUNT_PROFILE=local-dev node src/admin/cli.ts deny steam:<steamid64>
  ```
- A ticket for a world, given an ID token, then that world's check and its later re-check:

  ```sh
  curl -sS http://localhost:4455/ticket \
    -H "Authorization: Bearer $ID_TOKEN" -H 'Content-Type: application/json' \
    -d '{"world":"spki:<fingerprint>/<database>"}'
  curl -sS http://localhost:4455/world/check -H 'Content-Type: application/json' \
    -d '{"ticket":"<the ticket>","names":["spki:<fingerprint>/<database>"],"world":"<64 hex digits>"}'
  curl -sS http://localhost:4455/world/check -H 'Content-Type: application/json' \
    -d '{"handle":"<the handle answered>","world":"<the same 64 hex digits>"}'
  ```
- `just account-test` runs the package's tests and `just account-typecheck` its typecheck. Both are
  part of `just ci` and of the `account-service` job in `.github/workflows/ci.yml`. `just lint`
  lints the package with the rest of the tree.
- Each recipe first installs the package's dependencies from `account-service/package-lock.json`
  when they are absent or older than the lock file, running no dependency's install script. It
  leaves a `node_modules` that is a symlink alone.
- The tests listen on a port the system chooses and send the issuer's `Host`, so they never need
  port 4455.

## Operator inputs

Recorded: the dev profiles' ordinary Steam Web API key exists, registered for `localhost`. It is
kept with `MR_STEAM_APP_ID=480` in `~/.config/monster-realm/steam-dev.env` on the operator's
machine (mode 600, outside every repository); a run sources that file and never prints, copies or
commits it. No other input is recorded.

| Input | Who supplies it | Recorded here as |
|---|---|---|
| The host behind `auth.monster-realm.spookyowltech.com` | the operator points the name at a host that runs the service | the host and the date |
| An ordinary Steam Web API key for the dev profiles | the operator; it stays in a file outside every repository | that it exists (never the key) |
| The Steam app id and a publisher Web API key | the operator; the key goes only into the production deployment's secret store, which hands it to the service as `MR_STEAM_PUBLISHER_KEY` | the app id (never the key) |
| The production host and issuer domain | the operator | the issuer URL every release module trusts |
| The `hosted-dev` handle key | the operator makes it on the host and backs it up with the login key | that it exists (never the key) |
| The two check names of each hosted issuer | the operator gives `ipv4.<issuer host>` an `A` record alone and `ipv6.<issuer host>` an `AAAA` record alone, both to the host that runs the service | the names and the date |

## Runbook

The deployment recipe is `ops/auth/` (the image from `account-service/Dockerfile` behind Caddy),
and its commands are in [`runbooks/account-service.md`](runbooks/account-service.md). This
section holds the rules those procedures follow.

### Start

`just account-dev` runs `local-dev` from the checkout; `docker compose --profile <profile> up -d`
in `ops/auth/` runs the image. A `hosted-dev` instance needs `MR_ACCOUNT_DATA_DIR`, a key file
marked `hosted-dev`, and `handle-keys.json` beside it, marked the same; the service writes neither
(the runbook makes both in the keys volume). The recipe sets `MR_ACCOUNT_TRUSTED_PROXY` to the
ranges its Caddy connects from.

An `attestation-keys.json` in a key or data directory is unused: the service does not open, change
or delete it, and it does not stop a start, whatever it holds. The operator may delete it. An image
that serves `/attest` refuses a `hosted-dev` start without that file, so an operator who may roll
back to such an image keeps the file until then. A file of that name is read only if
`MR_ACCOUNT_KEY_FILE` or `MR_ACCOUNT_HANDLE_KEY_FILE` names it, and is then that setting's file.

### Admin accounts

`node src/admin/cli.ts <command>` from `account-service/`, with the instance's `MR_ACCOUNT_*`
settings. It refuses the `production` profile, exits 1 with one line on stderr when it refuses a
request, and exits 2 with its usage for anything that is not a command.

| Command | Does |
|---|---|
| `create-account <email> [--not-entitled]` | Makes an account, entitled unless the flag is given, and prints its generated password. Refuses an email that has an account. |
| `reset-password <email>` | Replaces the password with a new generated one and prints it. The account's subject and flag stay. |
| `set-entitlement <email> entitled\|not-entitled` | Sets whether the account owns the game. Clearing it takes effect at the account's next sign-in, code exchange or refresh, which is refused and revokes that chain; an ID token already issued lasts until its `exp`, an hour at most. |
| `set-entitlement steam:<steamid64> entitled\|not-entitled` | Sets a Steam account's dev flag, the only thing that entitles a Steam player on a dev profile. The account needs no sign-in first, and one with no flag is not entitled. Prints `sub=` and `entitled=`. |
| `deny steam:<steamid64>` | Puts the SteamID on the deny-list: not entitled, whatever its flag or Steam says. Prints `sub=` and `denied=true`. |
| `allow steam:<steamid64>` | Takes it off the deny-list; its flag is as it stood. Prints `sub=` and `denied=false`. |
| `set-client <client-id> <redirect-uri>` | Registers a client, or replaces its redirect address. The address is `https:`, or `http:` on `localhost`, `127.0.0.1` or `[::1]`, written in its canonical form (`http://localhost:5290/`, with the slash), with no user, password or fragment. |

A Steam account is written `steam:` and the 17 digits of its SteamID. Anything else that begins
`steam:`, and for `deny` and `allow` any other target at all, is refused after the `production`
check and before the command loads its configuration or touches the disk. The deny-list has no
other writer, and the command refuses `production`, so no SteamID can be denied there.

A password is printed once and stored nowhere: hand it over, or reset it. A reset ends the
account's existing sign-ins: a code or refresh token from a sign-in in an earlier second is
refused and its chain revoked. An email locked for a source address gets
one attempt back there as each of its failures turns ten minutes old, and all of them at a restart. Run one command at a time against an
account: two writing the same account at the same instant can overwrite each other.

### Key rotation

The key file is an ordered list, read at start: a key added after the first is published and does
not sign; moved to the front it signs; taken out of the file it is published by nobody. Each change
takes effect at the next start. The service and the admin command never edit the file; the
runbook's rotation steps do.

The handle key file is an ordered list too: its first key seals and every key opens. A new first
key changes no account's standing in a world whose module reads `others`: the world replaces the
stored handle at the account's next ticket check or at its re-check, whichever comes first, because
a redeemed ticket's answer lists the account's handles under the other keys and a world that
presents a handle under an older key is answered with the new one. An account the world already
holds as two rows keeps both. A world whose module does not read `others` replaces handles at the
re-check only: there, after the key change and before the world has re-checked the first client, a
player who opens the world from a second client is taken for a new account and starts with no
character, and a ticket check from the first client itself is refused. A key taken out of the file strands every
handle still under it: a world that presents one is told it is no handle of ours, and the account
behind it reaches that world's character again only if the key is put back. Keep every key that has
ever sealed.

### Backup and restore

Everything to keep is the key file, the handle key file and `account.sqlite`. Losing the handle
key file loses every world's link between an account and its character, as losing the database
loses the accounts. Copy the database with the service stopped, or through SQLite's own backup
(the runbook uses `VACUUM INTO` on the running service): a plain copy of a file being written
can be torn. The
database holds the accounts (emails and password hashes), the clients and the refresh-token chains
(as digests): a restored copy keeps every player who signed in before the backup signed in, and
undoes what changed after it (the runbook's "What a restore brings back").

### Moving to another host

A module derives an account's identity from the issuer URL and the subject of its token
(`docs/DECISIONS.md`, "Accounts, guest identity and the claim flow"), so the issuer's name moves
with the service; the key file, the handle key file and the database move with it, and the two
check names move to the new host with the issuer's.
