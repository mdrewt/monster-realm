//! Every rule a desktop shell enforces in its own process: which request a scheme answers and
//! with what type, the response headers, the shell document for a typed address and the script
//! that defines it, and the checks behind the shell bridge's functions.
//!
//! Pure functions: no I/O, no clock, no global state. A Tauri shell links this crate; Electron's
//! main process runs it as wasm (`desktop/shell-core-wasm`). `vectors/` states each function's
//! expected answers. The native build is tested against every file; the wasm build against those
//! of the functions it exports.
#![forbid(unsafe_code)]

use serde::Serialize;

/// The scheme the game page is served on.
pub const GAME_SCHEME: &str = "mr";
/// The scheme the launcher page is served on.
pub const LAUNCHER_SCHEME: &str = "mr-shell";
/// The largest file the bridge's `saveFile` writes, in bytes (32 MiB).
pub const SAVED_FILE_MAX_BYTES: u64 = 33_554_432;

/// Why an input was refused. The reason is fixed text and never carries a value from the input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refusal(&'static str);

impl Refusal {
    /// The reason, as a shell shows it.
    pub fn reason(&self) -> &'static str {
        self.0
    }
}

const ORIGIN_SCHEME: Refusal = Refusal("the address must start with ws:// or wss://");
const ORIGIN_HOST: Refusal = Refusal(
    "the server's host must be a name or an IPv4 address in letters, digits, dots and hyphens; join a server at an IPv6 address by a name",
);
const ORIGIN_PORT: Refusal = Refusal("the server's port must be a number from 1 to 65535");
const ENDPOINT: Refusal = Refusal(
    "the telemetry endpoint must be https://, a host name or an IPv4 address and optionally a port, with nothing after it but one slash",
);
const ACCOUNT_SERVICE: Refusal = Refusal(
    "the account service must be https://host[:port], or http:// on localhost or 127.0.0.1",
);
const SAVED_NAME: Refusal =
    Refusal("the file name must be letters, digits, dots, hyphens and underscores ending in .json");
const SAVED_TYPE: Refusal = Refusal("the file type must be application/json");
const SAVED_SIZE: Refusal = Refusal("the file is larger than 32 MiB");
const PIN_FINGERPRINT: Refusal = Refusal("the fingerprint must be 64 characters of 0-9 and a-f");
const PIN_SCHEME: Refusal = Refusal("an address with a fingerprint must start with wss://");
const OFFICIAL_SCHEME: Refusal = Refusal(
    "the official server's address must start with wss:// unless its host is this computer",
);
const OFFICIAL_DB: Refusal =
    Refusal("the official server's database must be letters, digits, hyphens and underscores");
const BUNDLE_NAME: Refusal =
    Refusal("the bundle file's name holds a character a request cannot match");
const BUNDLE_TYPE: Refusal = Refusal("the bundle file has no content type");

/// The name a scheme answers `/` with.
const INDEX: &str = "index.html";
/// The classic script a browser host serves the shell document from. A shell sets the document
/// through its own hook and never serves this name.
const SHELL_CONFIG_SCRIPT: &str = "shell-config.js";

/// The index in `files` of the file a scheme serves for the request path `path` (the path as the
/// webview sent it, without its query), or `None`, which a shell answers with 404.
///
/// `/` is `index.html`. Any other path must be `/` followed by an entry of `files`, byte for byte:
/// nothing is decoded, case-folded or normalized, and no path is joined to a directory. So a `..`
/// segment, a percent-encoded one, a backslash, a doubled slash and an absolute path are refused
/// because none is a name in the list. `shell-config.js` is refused even when listed, and so is a
/// name `content_type` has no type for.
pub fn served_file(path: &str, files: &[&str]) -> Option<usize> {
    let name = match path.strip_prefix('/')? {
        "" => INDEX,
        rest => rest,
    };
    if name == SHELL_CONFIG_SCRIPT {
        return None;
    }
    content_type(name)?;
    files.iter().position(|file| *file == name)
}

/// The `Content-Type` of a served file, by the text after the last `.` of its name. A name
/// outside the table has no type and is not served.
pub fn content_type(name: &str) -> Option<&'static str> {
    let (_, extension) = name.rsplit_once('.')?;
    match extension {
        "html" => Some("text/html; charset=utf-8"),
        "js" => Some("text/javascript; charset=utf-8"),
        "css" => Some("text/css; charset=utf-8"),
        "json" => Some("application/json"),
        "wasm" => Some("application/wasm"),
        "png" => Some("image/png"),
        "woff2" => Some("font/woff2"),
        "woff" => Some("font/woff"),
        "ttf" => Some("font/ttf"),
        _ => None,
    }
}

/// Why a bundle file named `name` stops a shell's build or start, or `None`. A request matches a
/// name byte for byte and undecoded, so a name must be one or more of `[A-Za-z0-9._/-]`; and a
/// file `content_type` has no type for could never be served. `shell-config.js` is the one name
/// a bundle may hold that no scheme serves.
pub fn bundle_file_refusal(name: &str) -> Option<Refusal> {
    let plain = !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'));
    if !plain {
        return Some(BUNDLE_NAME);
    }
    if name != SHELL_CONFIG_SCRIPT && content_type(name).is_none() {
        return Some(BUNDLE_TYPE);
    }
    None
}

/// One scheme's bundle: the scheme and the one host it serves, the names it may serve, and the
/// policy its responses carry. A site with no policy answers nothing (the game scheme while no
/// world is open).
#[derive(Debug, Clone, Copy)]
pub struct Site<'a> {
    pub scheme: &'a str,
    pub host: &'a str,
    pub files: &'a [&'a str],
    pub policy: Option<&'a str>,
    /// Whether its responses carry `connection_allowlist`. A shell asks for it only where its
    /// pages run in a Chromium the shell itself ships, the one webview the header's effect is
    /// measured in (`docs/local-play.md` section 2).
    pub allowlist: bool,
}

/// What a scheme answers a request with: the status, the index in the site's file list of the
/// file to send (never text from the request), and the response headers in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    pub status: u16,
    pub file: Option<usize>,
    pub headers: Vec<(&'static str, String)>,
}

/// The answer to `method url` on `site`. 404 unless the method is `GET`, the site has a policy,
/// the address is on the site's scheme at its host exactly (no port, no userinfo, no other letter
/// case), and `served_file` names a file for the path: the address after the host, up to its
/// query or fragment, undecoded. Every answer carries the policy (the launcher's when the site
/// has none), `X-Content-Type-Options: nosniff` and the `Permissions-Policy`; every answer of a
/// site that asks for it, the `Connection-Allowlist`; a 200 also its `Content-Type`.
pub fn answer_request(method: &str, url: &str, site: &Site<'_>) -> Answer {
    let mut answer = Answer {
        status: 404,
        file: None,
        headers: vec![
            (
                "Content-Security-Policy",
                site.policy
                    .map_or_else(|| launcher_policy().to_owned(), str::to_owned),
            ),
            ("X-Content-Type-Options", "nosniff".to_owned()),
            ("Permissions-Policy", permissions_policy().to_owned()),
        ],
    };
    if site.allowlist {
        answer
            .headers
            .push(("Connection-Allowlist", connection_allowlist().to_owned()));
    }
    if method != "GET" || site.policy.is_none() {
        return answer;
    }
    let after_host = url
        .strip_prefix(site.scheme)
        .and_then(|rest| rest.strip_prefix("://"))
        .and_then(|rest| rest.strip_prefix(site.host))
        .filter(|rest| rest.starts_with('/'));
    let Some(after_host) = after_host else {
        return answer;
    };
    let path = after_host.split(['?', '#']).next().unwrap_or_default();
    let served = served_file(path, site.files)
        .and_then(|index| Some((index, content_type(site.files.get(index)?)?)));
    if let Some((index, kind)) = served {
        answer.status = 200;
        answer.file = Some(index);
        answer.headers.push(("Content-Type", kind.to_owned()));
    }
    answer
}

/// A world server's origin, `scheme://host[:port]`, as `world_origin` wrote it. Only that
/// function makes one, so a policy never holds text that was not checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorldOrigin(String);

impl WorldOrigin {
    /// The origin's text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Whether `label` is one or more of `[A-Za-z0-9-]` that starts and ends with a letter or digit.
fn is_host_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    let edge = |b: Option<&u8>| b.is_some_and(u8::is_ascii_alphanumeric);
    edge(bytes.first())
        && edge(bytes.last())
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

/// Whether `label` is a decimal number from 0 to 255 with no leading zero.
fn is_ipv4_part(label: &str) -> bool {
    let plain = label == "0" || !label.starts_with('0');
    plain && label.len() <= 3 && label.parse::<u8>().is_ok()
}

/// Whether a URL parser would read a host ending in `label` as an IPv4 address: the label is all
/// digits, or starts with `0x`.
fn reads_as_number(label: &str) -> bool {
    label.bytes().all(|b| b.is_ascii_digit())
        || label.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("0x"))
}

/// Whether `host` is a name or a canonical dotted-quad IPv4 address that a policy's host source
/// can carry and a URL parser reads as written.
fn is_host(host: &str) -> bool {
    if host.len() > 253 {
        return false;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if !labels.iter().all(|label| is_host_label(label)) {
        return false;
    }
    // A parser canonicalises every numeric spelling (`0x7f.1`, `127.1`, `2130706433`) to four
    // decimal parts, which the text written into the policy would then not match.
    match labels.last() {
        Some(last) if reads_as_number(last) => {
            labels.len() == 4 && labels.iter().all(|label| is_ipv4_part(label))
        }
        _ => true,
    }
}

/// Whether `port` is a number from 1 to 65535 with no leading zero.
fn is_port(port: &str) -> bool {
    let digits = !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit());
    digits && !port.starts_with('0') && port.parse::<u16>().is_ok()
}

/// The origin of the world server at `uri`, for a policy's `connect-src`.
///
/// The scheme is `ws` or `wss` in any letter case; the host a name or a canonical IPv4 address in
/// `[A-Za-z0-9.-]`; the port, when the `:` is there, a number from 1 to 65535. The answer is
/// written again from those parts, scheme and host in lower case. The path is not read. This
/// refuses addresses the client's resolver accepts (a host holding `;`, `,`, `'` or `*`, a name in
/// another script, an empty port, a bracketed IPv6 address): such text would end a directive or
/// widen a source in a policy.
pub fn world_origin(uri: &str) -> Result<WorldOrigin, Refusal> {
    let (scheme, rest) = uri.split_once("://").ok_or(ORIGIN_SCHEME)?;
    if !scheme.eq_ignore_ascii_case("ws") && !scheme.eq_ignore_ascii_case("wss") {
        return Err(ORIGIN_SCHEME);
    }
    let authority = rest
        .split_once('/')
        .map_or(rest, |(authority, _)| authority);
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    if !is_host(host) {
        return Err(ORIGIN_HOST);
    }
    let mut origin = format!(
        "{}://{}",
        scheme.to_ascii_lowercase(),
        host.to_ascii_lowercase()
    );
    if let Some(port) = port {
        if !is_port(port) {
            return Err(ORIGIN_PORT);
        }
        origin.push(':');
        origin.push_str(port);
    }
    Ok(WorldOrigin(origin))
}

/// A telemetry endpoint's origin, `https://host[:port]`, as `telemetry_origin` wrote it. Only
/// that function makes one, so a policy never holds text that was not checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelemetryOrigin(String);

impl TelemetryOrigin {
    /// The origin's text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// The origin of the telemetry endpoint a build names, for a policy's `connect-src`.
///
/// The text is `https://` in any letter case, a host and optionally a port as `world_origin`
/// takes them, and optionally one final `/`. The answer is written again from those parts, in
/// lower case and with no slash. Anything else is refused: another scheme, userinfo, a path, a
/// query, a fragment, space around it. Such text would end a directive or widen a source in a
/// policy, or name another place than the client's exporter posts to.
pub fn telemetry_origin(endpoint: &str) -> Result<TelemetryOrigin, Refusal> {
    let (scheme, rest) = endpoint.split_once("://").ok_or(ENDPOINT)?;
    if !scheme.eq_ignore_ascii_case("https") {
        return Err(ENDPOINT);
    }
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    // A second slash, a path, `?`, `#` and `@` are no part of a host or of a port.
    if !is_host(host) || !port.is_none_or(is_port) {
        return Err(ENDPOINT);
    }
    let mut origin = format!("https://{}", host.to_ascii_lowercase());
    if let Some(port) = port {
        origin.push(':');
        origin.push_str(port);
    }
    Ok(TelemetryOrigin(origin))
}

/// An account service's origin, `https://host[:port]` or `http://` on this computer, as
/// `account_service_origin` wrote it. Only that function makes one, so a policy never holds
/// text that was not checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountServiceOrigin(String);

impl AccountServiceOrigin {
    /// The origin's text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Steam's sign-in origin, which a sign-in that starts at the account service may be redirected
/// to: a browser holds every redirect of a form's post to the page's `form-action`.
pub const STEAM_SIGN_IN_ORIGIN: &str = "https://steamcommunity.com";

/// The origin of the account service a build's page signs a browser in at, for the policy of a
/// page the gate serves.
///
/// The text is `https://`, a host and optionally a port, and optionally one final `/`, as
/// `telemetry_origin` takes an endpoint; or the same under `http://` when the host is
/// `localhost` or `127.0.0.1`, where a developer's account service listens. The answer is
/// written again from those parts, in lower case and with no slash. Anything else is refused.
pub fn account_service_origin(issuer: &str) -> Result<AccountServiceOrigin, Refusal> {
    let (scheme, rest) = issuer.split_once("://").ok_or(ACCOUNT_SERVICE)?;
    let scheme = scheme.to_ascii_lowercase();
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    if !is_host(host) || !port.is_none_or(is_port) {
        return Err(ACCOUNT_SERVICE);
    }
    let host = host.to_ascii_lowercase();
    let this_computer = host == "localhost" || host == "127.0.0.1";
    if scheme != "https" && !(scheme == "http" && this_computer) {
        return Err(ACCOUNT_SERVICE);
    }
    let mut origin = format!("{scheme}://{host}");
    if let Some(port) = port {
        origin.push(':');
        origin.push_str(port);
    }
    Ok(AccountServiceOrigin(origin))
}

/// The game page's policy, whose `connect-src` names `sources` and whose `form-action` is
/// `form_action`.
fn game_policy(sources: &str, form_action: &str) -> String {
    format!(
        "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self'; \
         style-src-attr 'unsafe-inline'; img-src 'self'; font-src 'self'; \
         connect-src 'self' {sources}; worker-src blob:; base-uri 'none'; \
         form-action {form_action}; frame-ancestors 'none'; object-src 'none'"
    )
}

/// The world's server under both of its schemes, as `connect-src` names it.
fn world_sources(origin: &WorldOrigin) -> String {
    let socket = origin.as_str();
    // `ws` becomes `http` and `wss` becomes `https`: the scheme's first two letters change.
    let http = socket.strip_prefix("ws").unwrap_or(socket);
    format!("{socket} http{http}")
}

/// The game page's content security policy: the least the unchanged client runs under.
/// `connect-src` names the page's own origin (the wasm module is fetched from it) and the world's
/// server under both of its schemes, and nothing else: the WebSocket origin, and the same host and
/// port over `http:` (`https:` for `wss:`), where the SDK exchanges a kept reconnect token before
/// it opens the socket. A webview does not let a `ws:` source stand for `http:`.
pub fn content_security_policy(origin: &WorldOrigin) -> String {
    game_policy(&world_sources(origin), "'none'")
}

/// `content_security_policy` for a world whose player turned telemetry on: `connect-src` also
/// names the build's telemetry endpoint, where the page's exporter posts, and nothing else
/// differs.
pub fn content_security_policy_with_telemetry(
    origin: &WorldOrigin,
    telemetry: &TelemetryOrigin,
) -> String {
    game_policy(
        &format!("{} {}", world_sources(origin), telemetry.as_str()),
        "'none'",
    )
}

/// `content_security_policy` for a page the gate serves to a browser, which signs in at the
/// account service `service`: `connect-src` also names the service, where the page redeems the
/// code a sign-in came back with, and `form-action` names the service, where the page posts the
/// sign-in's start, and Steam's sign-in origin, where the service may redirect that post.
/// Nothing else differs.
pub fn content_security_policy_with_account_service(
    origin: &WorldOrigin,
    service: &AccountServiceOrigin,
) -> String {
    let service = service.as_str();
    game_policy(
        &format!("{} {service}", world_sources(origin)),
        &format!("{service} {STEAM_SIGN_IN_ORIGIN}"),
    )
}

/// The `Referrer-Policy` of a page that posts a sign-in's start to `service`: the browser must
/// send the page's origin with that post. Toward an `https:` service the policy is the one a
/// browser applies by default. Toward an `http:` one, which is on this computer, an `https:`
/// page sends its origin only under `origin`.
pub fn referrer_policy(service: &AccountServiceOrigin) -> &'static str {
    if service.as_str().starts_with("https://") {
        "strict-origin-when-cross-origin"
    } else {
        "origin"
    }
}

/// The launcher page's content security policy: it runs no wasm and opens no connection.
pub fn launcher_policy() -> &'static str {
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; \
     connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; \
     object-src 'none'"
}

/// The `Permissions-Policy` sent with every response: each powerful feature the client does not
/// use, allowed for no origin. The header has no form that denies everything, and the client
/// reads gamepads, so `gamepad` is not listed.
pub fn permissions_policy() -> &'static str {
    "accelerometer=(), ambient-light-sensor=(), bluetooth=(), browsing-topics=(), camera=(), \
     clipboard-read=(), display-capture=(), encrypted-media=(), geolocation=(), gyroscope=(), \
     hid=(), idle-detection=(), local-fonts=(), magnetometer=(), microphone=(), midi=(), \
     payment=(), publickey-credentials-get=(), screen-wake-lock=(), serial=(), sync-xhr=(), \
     usb=(), window-management=(), xr-spatial-tracking=()"
}

/// The `Connection-Allowlist` a page is served under where its webview reads the header: what
/// keeps the page from sending anything through WebRTC, which no directive of a policy governs.
/// A page under the header opens no peer connection unless the header says `webrtc=allow`, and
/// that rule is all it is sent for. Its list admits every address and `redirects=allow` lets a
/// redirect through, so which address a page reaches stays `connect-src`'s answer, and a
/// navigation still arrives at the shell's own refusal: under a list of the world's addresses
/// alone the webview fails the navigation itself and shows its error page.
pub fn connection_allowlist() -> &'static str {
    "(\"*://*:*\");redirects=allow"
}

#[derive(Serialize)]
struct Connection<'a> {
    uri: &'a str,
    db: &'a str,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    fingerprint: Option<&'a str>,
}

#[derive(Serialize)]
struct Document<'a> {
    connection: Connection<'a>,
    host: &'static str,
}

/// The shell document for a typed address, as JSON:
/// `{"connection":{"uri":…,"db":…,"kind":"private"},"host":"desktop"}`. It takes two strings, so
/// no input reaches `kind` and no other field exists to carry one.
pub fn private_document(uri: &str, db: &str) -> String {
    document(uri, db, "private", None)
}

fn document(uri: &str, db: &str, kind: &'static str, fingerprint: Option<&str>) -> String {
    let document = Document {
        connection: Connection {
            uri,
            db,
            kind,
            fingerprint,
        },
        host: "desktop",
    };
    // String fields and two literals: serializing them cannot fail.
    serde_json::to_string(&document).unwrap_or_default()
}

/// The shell document for an invite that pins its server's certificate, as JSON:
/// `{"connection":{"uri":…,"db":…,"kind":"private","fingerprint":…},"host":"desktop"}`.
///
/// `fingerprint` must be the SHA-256 of the certificate's public key as an invite prints it, 64
/// characters of `0-9` and `a-f`: no other spelling of the digest is accepted, so two documents
/// for one certificate carry the same text. The address must start with `wss://` in any letter
/// case: a pin is checked in a TLS handshake, and `ws:` has none. The fingerprint is checked
/// first. Only a shell that enforces the pin may write this document.
pub fn pinned_document(uri: &str, db: &str, fingerprint: &str) -> Result<String, Refusal> {
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    if fingerprint.len() != 64 || !fingerprint.bytes().all(hex) {
        return Err(PIN_FINGERPRINT);
    }
    let secure = uri
        .get(..6)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("wss://"));
    if !secure {
        return Err(PIN_SCHEME);
    }
    Ok(document(uri, db, "private", Some(fingerprint)))
}

/// Whether the server at `origin` is this computer: the host is `localhost`, or a dotted quad
/// whose first part is `127`.
fn is_this_computer(origin: &WorldOrigin) -> bool {
    let authority = origin
        .as_str()
        .split_once("://")
        .map_or("", |(_, rest)| rest);
    let host = authority
        .split_once(':')
        .map_or(authority, |(host, _)| host);
    let parts: Vec<&str> = host.split('.').collect();
    host == "localhost"
        || (parts.len() == 4 && parts[0] == "127" && parts.iter().all(|part| is_ipv4_part(part)))
}

/// The shell document for the official server a build names, as JSON:
/// `{"connection":{"uri":…,"db":…,"kind":"official"},"host":"desktop"}`.
///
/// The address must be one `world_origin` accepts (its refusal is answered), and must start with
/// `wss://` in any letter case unless its host is this computer: the player's account token
/// travels on this connection. `db` is one or more of `[A-Za-z0-9_-]`. The address is checked
/// first. No input reaches `kind`, and the address is written as given.
pub fn official_document(uri: &str, db: &str) -> Result<String, Refusal> {
    let origin = world_origin(uri)?;
    if !origin.as_str().starts_with("wss://") && !is_this_computer(&origin) {
        return Err(OFFICIAL_SCHEME);
    }
    let plain = |b: u8| b.is_ascii_alphanumeric() || b == b'-' || b == b'_';
    if db.is_empty() || !db.bytes().all(plain) {
        return Err(OFFICIAL_DB);
    }
    Ok(document(uri, db, "official", None))
}

/// The text of the script that defines the shell document for a shell that injects script (a
/// Tauri initialization script): `json` parsed and deeply frozen, as an own, non-writable,
/// non-configurable property of the page global. The document travels as a JSON string literal
/// handed to `JSON.parse`, with `<`, U+2028 and U+2029 written as escapes, so no character of an
/// address is ever script text.
pub fn document_script(json: &str) -> String {
    // Serializing a string cannot fail.
    let literal = serde_json::to_string(json)
        .unwrap_or_default()
        .replace('<', "\\u003c")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    format!(
        "(()=>{{const f=(o)=>{{for(const v of Object.values(o))if(v&&typeof v===\"object\")f(v);\
         return Object.freeze(o)}};Object.defineProperty(globalThis,\"__MR_SHELL_CONFIG__\",\
         {{value:f(JSON.parse({literal})),writable:false,configurable:false,enumerable:true}})}})();"
    )
}

/// The addresses the bridge's `openExternal` hands to the system browser.
const EXTERNAL_ALLOW_LIST: [&str; 1] = ["https://store.steampowered.com/"];

/// Whether `url` is, character for character, a member of the allow-list.
pub fn external_allowed(url: &str) -> bool {
    EXTERNAL_ALLOW_LIST.contains(&url)
}

/// How long after one address was handed to the system browser the next is refused, in
/// milliseconds, so a page cannot fill the player's browser with tabs.
pub const OPEN_EXTERNAL_GAP_MS: u64 = 1000;

/// Whether the bridge's `openExternal` hands `url` to the system browser: it is on the
/// allow-list, and none was handed over in the last `OPEN_EXTERNAL_GAP_MS` (`since_last_ms`: the
/// time since the last one; `None`: none yet).
pub fn external_open_allowed(url: &str, since_last_ms: Option<u64>) -> bool {
    external_allowed(url) && since_last_ms.is_none_or(|since| since >= OPEN_EXTERNAL_GAP_MS)
}

/// How long after the overlay was asked for the next request is ignored, in milliseconds, so a
/// page that reports Shift+Tab in a loop cannot hold the keyboard.
pub const OPEN_OVERLAY_GAP_MS: u64 = 1000;

/// Whether a relayed Shift+Tab asks Steam for its overlay: Steam is there (`steam`), the overlay
/// is not open (`overlay_open`), and none was asked for in the last `OPEN_OVERLAY_GAP_MS`
/// (`since_last_ms`: the time since the last request that was passed on; `None`: none yet).
pub fn overlay_open_allowed(steam: bool, overlay_open: bool, since_last_ms: Option<u64>) -> bool {
    steam && !overlay_open && since_last_ms.is_none_or(|since| since >= OPEN_OVERLAY_GAP_MS)
}

/// The Steam app id in `text` (the content of `steam_appid.txt`): after `str::trim`, 1 to 10
/// ASCII digits whose value is at least 1 and at most `u32::MAX`. Anything else is `None`.
pub fn steam_app_id(text: &str) -> Option<u32> {
    let digits = text.trim();
    if digits.is_empty() || digits.len() > 10 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok().filter(|id| *id != 0)
}

/// The stems Windows reserves for devices, whatever follows the first `.`.
const DEVICE_STEMS: [&str; 22] = [
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

/// Whether `name` is a file name the bridge's `saveFile` suggests: at most 100 bytes of
/// `[A-Za-z0-9._-]` that start with a letter or digit and end in `.json`, with a stem that is not
/// a Windows device name.
fn is_saved_name(name: &str) -> bool {
    let plain = name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    let starts = name
        .bytes()
        .next()
        .is_some_and(|b| b.is_ascii_alphanumeric());
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    name.len() <= 100
        && plain
        && starts
        && name.ends_with(".json")
        && !DEVICE_STEMS.contains(&stem.as_str())
}

/// Why the bridge's `saveFile` refuses a file, or `None` when it may offer the save dialog. The
/// name is checked first, then the type, then the size.
pub fn saved_file_refusal(name: &str, mime_type: &str, byte_len: u64) -> Option<Refusal> {
    if !is_saved_name(name) {
        return Some(SAVED_NAME);
    }
    if mime_type != "application/json" {
        return Some(SAVED_TYPE);
    }
    if byte_len > SAVED_FILE_MAX_BYTES {
        return Some(SAVED_SIZE);
    }
    None
}
