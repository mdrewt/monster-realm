//! Every rule a desktop shell enforces in its own process: which request a scheme answers and
//! with what type, the response headers, the shell document for a typed address, and the checks
//! behind the shell bridge's functions.
//!
//! Pure functions: no I/O, no clock, no global state. The Tauri shell links this crate; Electron's
//! main process runs it as wasm (`desktop/shell-core-wasm`). `vectors/` states each function's
//! expected answers; both builds are tested against those files.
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
const SAVED_NAME: Refusal =
    Refusal("the file name must be letters, digits, dots, hyphens and underscores ending in .json");
const SAVED_TYPE: Refusal = Refusal("the file type must be application/json");
const SAVED_SIZE: Refusal = Refusal("the file is larger than 32 MiB");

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

/// The game page's content security policy: the least the unchanged client runs under.
/// `connect-src` names the page's own origin (the wasm module is fetched from it) and the world's
/// server under both of its schemes, and nothing else: the WebSocket origin, and the same host and
/// port over `http:` (`https:` for `wss:`), where the SDK exchanges a kept reconnect token before
/// it opens the socket. A webview does not let a `ws:` source stand for `http:`.
pub fn content_security_policy(origin: &WorldOrigin) -> String {
    let socket = origin.as_str();
    // `ws` becomes `http` and `wss` becomes `https`: the scheme's first two letters change.
    let http = socket.strip_prefix("ws").unwrap_or(socket);
    format!(
        "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self'; \
         style-src-attr 'unsafe-inline'; img-src 'self'; font-src 'self'; \
         connect-src 'self' {socket} http{http}; worker-src blob:; base-uri 'none'; \
         form-action 'none'; frame-ancestors 'none'; object-src 'none'"
    )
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

#[derive(Serialize)]
struct Connection<'a> {
    uri: &'a str,
    db: &'a str,
    kind: &'static str,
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
    let document = Document {
        connection: Connection {
            uri,
            db,
            kind: "private",
        },
        host: "desktop",
    };
    // Two string fields and two literals: serializing them cannot fail.
    serde_json::to_string(&document).unwrap_or_default()
}

/// The addresses the bridge's `openExternal` hands to the system browser.
const EXTERNAL_ALLOW_LIST: [&str; 1] = ["https://store.steampowered.com/"];

/// Whether `url` is, character for character, a member of the allow-list.
pub fn external_allowed(url: &str) -> bool {
    EXTERNAL_ALLOW_LIST.contains(&url)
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
