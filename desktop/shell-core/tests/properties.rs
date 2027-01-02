//! Properties of the shell's rules over generated input.

use proptest::prelude::*;
use serde::Deserialize;
use shell_core::official_document;
use shell_core::{
    account_service_origin, content_security_policy_with_account_service, referrer_policy,
    AccountServiceOrigin, WorldOrigin, STEAM_SIGN_IN_ORIGIN,
};
use shell_core::{
    answer_request, connection_allowlist, document_script, Answer, Site, GAME_SCHEME,
};
use shell_core::{
    content_security_policy, content_type, private_document, saved_file_refusal, served_file,
    world_origin, SAVED_FILE_MAX_BYTES,
};
use shell_core::{content_security_policy_with_telemetry, telemetry_origin, TelemetryOrigin};
use shell_core::{overlay_open_allowed, steam_app_id, OPEN_OVERLAY_GAP_MS};

/// The private document, read strictly: an unknown or doubled key fails to parse.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    connection: Connection,
    host: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Connection {
    uri: String,
    db: String,
    kind: String,
}

/// Text that tries to break out of a JSON string or a script element.
const HOSTILE_PIECES: &[&str] = &[
    "\"",
    "\\",
    "</script>",
    "\u{2028}",
    "\u{2029}",
    "\0",
    "\",\"kind\":\"official",
    "\"},\"host\":\"web",
    "\n",
    "{",
    "}",
    "é",
    "\u{1F600}",
];

fn document_text() -> BoxedStrategy<String> {
    prop_oneof![
        any::<String>(),
        prop::collection::vec(
            prop_oneof![
                prop::sample::select(HOSTILE_PIECES).prop_map(|p| p.to_owned()),
                any::<String>(),
            ],
            0..6,
        )
        .prop_map(|parts| parts.concat()),
    ]
    .boxed()
}

/// Plain bundle names, some without a content type, always with index.html and shell-config.js.
fn plain_files() -> impl Strategy<Value = Vec<String>> {
    prop::collection::vec(
        r"[a-z0-9]{1,8}(/[a-z0-9]{1,8}){0,2}\.(html|js|css|json|wasm|png|woff2|woff|ttf|map|svg)",
        0..6,
    )
    .prop_map(|mut files| {
        files.push("index.html".to_owned());
        files.push("shell-config.js".to_owned());
        files
    })
    .prop_shuffle()
}

/// Paths that are listed names, near misses of them, or anything at all.
fn site_and_path() -> impl Strategy<Value = (Vec<String>, String)> {
    plain_files().prop_flat_map(|files| {
        let path = prop_oneof![
            Just("/".to_owned()),
            prop::sample::select(files.clone()).prop_map(|f| format!("/{f}")),
            prop::sample::select(files.clone()).prop_map(|f| format!("/{}", f.to_uppercase())),
            prop::sample::select(files.clone()).prop_map(|f| format!("/{f}/")),
            any::<String>(),
            r"[/.%a-z0-9\\]{0,16}",
        ];
        (Just(files), path)
    })
}

/// Tokens that climb, decode or double a separator.
const ESCAPE_TOKENS: &[&str] = &[
    "..", "/../", "%2e%2e", "%2E%2E", "..%2f", "%2f", "%2F", "%5c", "%2e", "%61", "\\", "//", "%00",
];

/// A listed name with an escape token spliced in somewhere.
fn site_and_escaping_path() -> impl Strategy<Value = (Vec<String>, String)> {
    plain_files().prop_flat_map(|files| {
        let path = (
            prop::sample::select(files.clone()),
            prop::sample::select(ESCAPE_TOKENS),
            any::<prop::sample::Index>(),
        )
            .prop_map(|(name, token, at)| {
                let cut = at.index(name.len() + 1);
                format!("/{}{token}{}", &name[..cut], &name[cut..])
            });
        (Just(files), path)
    })
}

fn is_canonical_origin(origin: &str) -> bool {
    let Some(rest) = origin
        .strip_prefix("wss://")
        .or_else(|| origin.strip_prefix("ws://"))
    else {
        return false;
    };
    let (host, port) = match rest.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (rest, None),
    };
    let host = host.as_bytes();
    let host_ok = match (host.first(), host.last()) {
        (Some(first), Some(last)) => {
            host.iter()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'.' || *b == b'-')
                && (first.is_ascii_lowercase() || first.is_ascii_digit())
                && (last.is_ascii_lowercase() || last.is_ascii_digit())
        }
        _ => false,
    };
    let port_ok = match port {
        None => true,
        Some(port) => {
            let port = port.as_bytes();
            (1..=5).contains(&port.len()) && port.iter().all(u8::is_ascii_digit) && port[0] != b'0'
        }
    };
    host_ok && port_ok
}

fn uri_text() -> impl Strategy<Value = String> {
    prop_oneof![
        any::<String>(),
        r"(ws|wss|WS|Wss|http|wsx)://[a-zA-Z0-9.:@%/\[\] -]{0,20}",
        r"[wW][sS][sS]?://[a-zA-Z0-9]{1,5}(\.[a-zA-Z0-9-]{1,5}){0,4}(:[0-9]{1,6})?(/.{0,5})?",
    ]
}

/// The world's HTTP origin: the same host and port, ws -> http, wss -> https.
fn http_origin_of(origin: &str) -> String {
    if let Some(rest) = origin.strip_prefix("wss://") {
        format!("https://{rest}")
    } else if let Some(rest) = origin.strip_prefix("ws://") {
        format!("http://{rest}")
    } else {
        panic!("not a world origin: {origin:?}")
    }
}

/// The game policy, with the world's origin and its HTTP origin where the template says ORIGIN.
const GAME_POLICY_TEMPLATE: &str = "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self' ORIGIN; worker-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

fn control_char() -> impl Strategy<Value = char> {
    prop_oneof![0u32..0x20, Just(0x7fu32), 0x80u32..0xa0]
        .prop_map(|code| char::from_u32(code).expect("a control code point"))
}

/// Endings that look like .json but are not exactly it.
const NOT_JSON_ENDINGS: &[&str] = &[
    ".JSON",
    ".Json",
    ".json ",
    ".json.",
    ".json.exe",
    ".json\n",
    ".json/",
    ".jso",
    ".txt",
    "",
];

proptest! {
    /// For any uri and db the document parses to exactly connection{uri,db,kind:"private"} and host "desktop".
    #[test]
    fn lpw_11_5_private_document_is_private_for_any_text(uri in document_text(), db in document_text()) {
        let text = private_document(&uri, &db);
        let doc: Document = serde_json::from_str(&text)
            .map_err(|e| TestCaseError::fail(format!("{text:?} is not the document: {e}")))?;
        prop_assert_eq!(doc.connection.kind.as_str(), "private");
        prop_assert_eq!(doc.host.as_str(), "desktop");
        prop_assert_eq!(&doc.connection.uri, &uri);
        prop_assert_eq!(&doc.connection.db, &db);
        prop_assert!(text.starts_with("{\"connection\":{\"uri\":"), "key order: {text:?}");
        prop_assert!(text.ends_with(",\"kind\":\"private\"},\"host\":\"desktop\"}"), "key order: {text:?}");
    }

    /// An answer is always the entry the path names (or index.html for "/"), typed, and never shell-config.js.
    #[test]
    fn lpw_11_4_served_file_answers_only_the_named_entry((files, path) in site_and_path()) {
        let names: Vec<&str> = files.iter().map(String::as_str).collect();
        if let Some(index) = served_file(&path, &names) {
            prop_assert!(index < names.len(), "index {index} out of {names:?}");
            let entry = names[index];
            prop_assert_ne!(entry, "shell-config.js");
            prop_assert!(content_type(entry).is_some(), "untyped entry {entry:?}");
            prop_assert!(
                path == format!("/{entry}") || (path == "/" && entry == "index.html"),
                "path {path:?} answered entry {entry:?}"
            );
        }
    }

    /// No path holding .., %, \ or // is served when the bundle holds only plain names.
    #[test]
    fn lpw_11_4_served_file_refuses_escaping_paths((files, path) in site_and_escaping_path()) {
        let names: Vec<&str> = files.iter().map(String::as_str).collect();
        prop_assert_eq!(served_file(&path, &names), None, "path {:?}", path);
    }

    /// shell-config.js is never served, wherever it is listed.
    #[test]
    fn lpw_11_4_served_file_never_serves_shell_config(files in plain_files()) {
        let names: Vec<&str> = files.iter().map(String::as_str).collect();
        prop_assert_eq!(served_file("/shell-config.js", &names), None);
    }

    /// Every accepted origin is canonical, accepted again unchanged, and with its HTTP origin is the policy's only connect-src.
    #[test]
    fn lpw_11_3_world_origin_is_canonical_and_alone_in_connect_src(uri in uri_text()) {
        if let Ok(origin) = world_origin(&uri) {
            let text = origin.as_str();
            prop_assert!(is_canonical_origin(text), "{uri:?} answered {text:?}");
            let again = world_origin(text).map(|o| o.as_str().to_owned()).map_err(|r| r.reason());
            prop_assert_eq!(again, Ok(text.to_owned()));
            let policy = content_security_policy(&origin);
            let http_origin = http_origin_of(text);
            let expected_connect = format!("connect-src 'self' {text} {http_origin}");
            let connect: Vec<&str> = policy.split("; ").filter(|d| d.starts_with("connect-src")).collect();
            prop_assert_eq!(connect, vec![expected_connect.as_str()]);
            prop_assert_eq!(policy.matches(';').count(), GAME_POLICY_TEMPLATE.matches(';').count());
            prop_assert_eq!(policy, GAME_POLICY_TEMPLATE.replace("ORIGIN", &format!("{text} {http_origin}")));
        }
    }

    /// A name holding a slash or a backslash is refused.
    #[test]
    fn lpw_11_3_saved_file_refuses_a_separator(
        before in r"[A-Za-z0-9][A-Za-z0-9._-]{0,10}",
        separator in prop::sample::select(vec!['/', '\\']),
        after in r"[A-Za-z0-9._-]{0,10}",
        byte_len in 0..=SAVED_FILE_MAX_BYTES,
    ) {
        let name = format!("{before}{separator}{after}.json");
        prop_assert!(saved_file_refusal(&name, "application/json", byte_len).is_some(), "{name:?} was accepted");
    }

    /// A name holding a control character is refused.
    #[test]
    fn lpw_11_3_saved_file_refuses_a_control_character(
        before in r"[A-Za-z0-9][A-Za-z0-9._-]{0,10}",
        control in control_char(),
        after in r"[A-Za-z0-9._-]{0,10}",
        byte_len in 0..=SAVED_FILE_MAX_BYTES,
    ) {
        let name = format!("{before}{control}{after}.json");
        prop_assert!(saved_file_refusal(&name, "application/json", byte_len).is_some(), "{name:?} was accepted");
    }

    /// A name that does not end in exactly .json is refused.
    #[test]
    fn lpw_11_3_saved_file_refuses_a_name_not_ending_in_json(
        name in prop_oneof![
            any::<String>(),
            (r"[A-Za-z0-9][A-Za-z0-9._-]{0,10}", prop::sample::select(NOT_JSON_ENDINGS))
                .prop_map(|(base, ending)| format!("{base}{ending}")),
        ],
        byte_len in 0..=SAVED_FILE_MAX_BYTES,
    ) {
        prop_assume!(!name.ends_with(".json"));
        prop_assert!(saved_file_refusal(&name, "application/json", byte_len).is_some(), "{name:?} was accepted");
    }
}

/// An official address: well formed or nearly so, at this computer or elsewhere, or any text.
fn official_uri_text() -> impl Strategy<Value = String> {
    prop_oneof![
        uri_text(),
        document_text(),
        r#"[wW][sS][sS]?://(localhost|LocalHost|127\.0\.0\.1|127\.[0-9]\.[0-9]\.[0-9]|127\.[0-9a]\.[0-9a]\.example|126\.0\.0\.1|play\.example)(:[1-9][0-9]{0,3})?(/["\\a-z]{0,5})?"#,
    ]
}

/// A database's name, mostly well formed.
fn official_db_text() -> impl Strategy<Value = String> {
    prop_oneof![3 => "[A-Za-z0-9_-]{1,12}", 1 => document_text()]
}

/// Whether the server at a canonical `origin` is reached over TLS or is this computer.
fn is_secure_or_local(origin: &str) -> bool {
    let Some(rest) = origin.strip_prefix("ws://") else {
        return origin.starts_with("wss://");
    };
    let host = rest.split(':').next().unwrap_or(rest);
    host == "localhost"
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|address| address.is_loopback())
}

proptest! {
    /// Whatever the uri and db, a document parses to exactly them, kind "official" and host "desktop".
    #[test]
    fn acs_12_1_official_document_is_official_for_any_text(uri in official_uri_text(), db in official_db_text()) {
        if let Ok(text) = official_document(&uri, &db) {
            let doc: Document = serde_json::from_str(&text)
                .map_err(|e| TestCaseError::fail(format!("{text:?} is not the document: {e}")))?;
            prop_assert_eq!(doc.connection.kind.as_str(), "official");
            prop_assert_eq!(doc.host.as_str(), "desktop");
            prop_assert_eq!(&doc.connection.uri, &uri);
            prop_assert_eq!(&doc.connection.db, &db);
        }
    }

    /// A document is written exactly for an address world_origin accepts, over TLS or at this computer, with a plain db.
    #[test]
    fn acs_12_1_official_document_is_written_only_for_a_safe_address(uri in official_uri_text(), db in official_db_text()) {
        let safe = world_origin(&uri).is_ok_and(|origin| is_secure_or_local(origin.as_str()));
        let plain = !db.is_empty()
            && db.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        prop_assert_eq!(official_document(&uri, &db).is_ok(), safe && plain, "uri {:?} db {:?}", uri, db);
    }
}

/// Whether `text` is `https://` and a canonical host and port.
fn is_canonical_endpoint(text: &str) -> bool {
    text.strip_prefix("https://")
        .is_some_and(|rest| is_canonical_origin(&format!("wss://{rest}")))
}

/// A host the rules accept: a name whose last label starts with a letter, or an IPv4 address.
fn endpoint_host() -> impl Strategy<Value = String> {
    prop_oneof![
        r"([a-zA-Z0-9]([a-zA-Z0-9-]{0,4}[a-zA-Z0-9])?\.){0,2}[a-zA-Z]([a-zA-Z0-9-]{0,4}[a-zA-Z0-9])?",
        any::<[u8; 4]>().prop_map(|[a, b, c, d]| format!("{a}.{b}.{c}.{d}")),
    ]
}

/// No port, or `:` and one from 1 to 65535.
fn endpoint_port() -> impl Strategy<Value = String> {
    prop_oneof![
        Just(String::new()),
        (1u16..=u16::MAX).prop_map(|port| format!(":{port}")),
    ]
}

/// A well-formed endpoint, in any letter case and with or without its final slash.
fn valid_endpoint() -> impl Strategy<Value = String> {
    (
        "[hH][tT][tT][pP][sS]",
        endpoint_host(),
        endpoint_port(),
        "/?",
    )
        .prop_map(|(scheme, host, port, slash)| format!("{scheme}://{host}{port}{slash}"))
}

/// Endpoint text: well formed, nearly so, a world's address, or anything at all.
fn endpoint_text() -> impl Strategy<Value = String> {
    prop_oneof![
        any::<String>(),
        valid_endpoint(),
        (
            valid_endpoint(),
            any::<char>(),
            any::<prop::sample::Index>()
        )
            .prop_map(|(mut text, c, at)| {
                text.insert(at.index(text.len() + 1), c);
                text
            }),
        r"(https|HTTPS|http|wss)://[a-zA-Z0-9.:@%/\[\]?#;,'*_ -]{0,20}",
        r"https://[a-zA-Z0-9]{1,5}(\.[a-zA-Z0-9-]{1,5}){0,4}(:[0-9]{1,6})?(/.{0,3})?",
        uri_text(),
    ]
}

/// The origin of an endpoint the rules must accept.
fn accepted(endpoint: &str) -> Result<TelemetryOrigin, TestCaseError> {
    telemetry_origin(endpoint)
        .map_err(|r| TestCaseError::fail(format!("{endpoint:?} was refused: {}", r.reason())))
}

/// Characters no endpoint's host may hold.
const NOT_IN_A_HOST: &[char] = &[
    ';', ',', '\'', '"', '*', ' ', '\t', '\n', '@', '?', '#', '_', '%',
];

proptest! {
    /// Any text is refused or answered as a canonical https origin, which is accepted again unchanged.
    #[test]
    fn lpw_16_4_telemetry_origin_is_canonical_or_refused(endpoint in endpoint_text()) {
        if let Ok(origin) = telemetry_origin(&endpoint) {
            let text = origin.as_str();
            prop_assert!(is_canonical_endpoint(text), "{endpoint:?} answered {text:?}");
            let again = accepted(text)?;
            prop_assert_eq!(again.as_str(), text);
        }
    }

    /// A well-formed endpoint is answered in lower case without its final slash.
    #[test]
    fn lpw_16_4_telemetry_origin_folds_a_well_formed_endpoint(endpoint in valid_endpoint()) {
        let expected = endpoint.strip_suffix('/').unwrap_or(&endpoint).to_ascii_lowercase();
        let origin = accepted(&endpoint)?;
        prop_assert_eq!(origin.as_str(), expected.as_str());
    }

    /// With telemetry the policy is the template with the endpoint's origin after the world's two, in its only connect-src.
    #[test]
    fn lpw_16_4_policy_with_telemetry_adds_only_the_endpoint(uri in uri_text(), endpoint in valid_endpoint()) {
        if let Ok(origin) = world_origin(&uri) {
            let telemetry = accepted(&endpoint)?;
            let sources = format!("{} {} {}", origin.as_str(), http_origin_of(origin.as_str()), telemetry.as_str());
            let policy = content_security_policy_with_telemetry(&origin, &telemetry);
            let expected_connect = format!("connect-src 'self' {sources}");
            let connect: Vec<&str> = policy.split("; ").filter(|d| d.starts_with("connect-src")).collect();
            prop_assert_eq!(connect, vec![expected_connect.as_str()]);
            prop_assert_eq!(policy.matches(';').count(), GAME_POLICY_TEMPLATE.matches(';').count());
            prop_assert_eq!(policy, GAME_POLICY_TEMPLATE.replace("ORIGIN", &sources));
        }
    }

    /// Without telemetry the policy is the template with the world's two origins, and holds an endpoint's text only where those do.
    #[test]
    fn lpw_16_4_policy_without_telemetry_names_no_endpoint(uri in uri_text(), endpoint in valid_endpoint()) {
        if let Ok(origin) = world_origin(&uri) {
            let telemetry = accepted(&endpoint)?;
            let own = format!("{} {}", origin.as_str(), http_origin_of(origin.as_str()));
            let policy = content_security_policy(&origin);
            prop_assert_eq!(policy.contains(telemetry.as_str()), own.contains(telemetry.as_str()));
            prop_assert_eq!(policy, GAME_POLICY_TEMPLATE.replace("ORIGIN", &own));
        }
    }

    /// One forbidden character anywhere in an accepted endpoint's host makes it refused.
    #[test]
    fn lpw_16_4_telemetry_origin_refuses_a_forbidden_character_in_the_host(
        host in endpoint_host(),
        port in endpoint_port(),
        bad in prop::sample::select(NOT_IN_A_HOST),
        at in any::<prop::sample::Index>(),
    ) {
        accepted(&format!("https://{host}{port}"))?;
        let cut = at.index(host.len() + 1);
        let endpoint = format!("https://{}{bad}{}{port}", &host[..cut], &host[cut..]);
        prop_assert!(telemetry_origin(&endpoint).is_err(), "{endpoint:?} was accepted");
    }

    /// A path segment after an accepted endpoint makes it refused.
    #[test]
    fn lpw_16_4_telemetry_origin_refuses_a_path(
        host in endpoint_host(),
        port in endpoint_port(),
        segment in "[a-zA-Z0-9._-]{1,8}/?",
    ) {
        accepted(&format!("https://{host}{port}/"))?;
        let endpoint = format!("https://{host}{port}/{segment}");
        prop_assert!(telemetry_origin(&endpoint).is_err(), "{endpoint:?} was accepted");
    }
}

/// A world's address the rules accept, in any letter case, with or without a path.
fn valid_world() -> impl Strategy<Value = String> {
    (
        "[wW][sS][sS]?",
        endpoint_host(),
        endpoint_port(),
        "(/[a-z]{0,4})?",
    )
        .prop_map(|(scheme, host, port, path)| format!("{scheme}://{host}{port}{path}"))
}

/// An account service on this computer over http, in any letter case.
fn valid_local_service() -> impl Strategy<Value = String> {
    (
        "[hH][tT][tT][pP]",
        r"[lL][oO][cC][aA][lL][hH][oO][sS][tT]|127\.0\.0\.1",
        endpoint_port(),
        "/?",
    )
        .prop_map(|(scheme, host, port, slash)| format!("{scheme}://{host}{port}{slash}"))
}

fn valid_service() -> impl Strategy<Value = String> {
    prop_oneof![valid_endpoint(), valid_local_service()]
}

/// Account service text: well formed, nearly so, or anything at all.
fn service_text() -> impl Strategy<Value = String> {
    prop_oneof![
        endpoint_text(),
        valid_service(),
        (
            valid_local_service(),
            any::<char>(),
            any::<prop::sample::Index>()
        )
            .prop_map(|(mut text, c, at)| {
                text.insert(at.index(text.len() + 1), c);
                text
            }),
        r"http://(localhost|127\.0\.0\.[0-9]|[a-z]{1,5})[.:/@;,'* a-z0-9]{0,8}",
    ]
}

/// The origin of a service the rules must accept.
fn accepted_service(issuer: &str) -> Result<AccountServiceOrigin, TestCaseError> {
    account_service_origin(issuer)
        .map_err(|r| TestCaseError::fail(format!("{issuer:?} was refused: {}", r.reason())))
}

/// The origin of a world the rules must accept.
fn accepted_world(uri: &str) -> Result<WorldOrigin, TestCaseError> {
    world_origin(uri)
        .map_err(|r| TestCaseError::fail(format!("{uri:?} was refused: {}", r.reason())))
}

/// Whether `text` is `http://`, `localhost` or `127.0.0.1`, and a canonical port or none.
fn is_canonical_local_service(text: &str) -> bool {
    text.strip_prefix("http://").is_some_and(|rest| {
        let host = rest.split(':').next().unwrap_or(rest);
        matches!(host, "localhost" | "127.0.0.1") && is_canonical_origin(&format!("ws://{rest}"))
    })
}

/// The sources of the policy's one directive called `name`.
fn sources_of<'a>(policy: &'a str, name: &str) -> Result<Vec<&'a str>, TestCaseError> {
    let found: Vec<Vec<&str>> = policy
        .split(';')
        .map(|directive| directive.split_whitespace().collect::<Vec<&str>>())
        .filter(|words| words.first() == Some(&name))
        .collect();
    prop_assert_eq!(found.len(), 1, "{} in {:?}", name, policy);
    Ok(found[0][1..].to_vec())
}

proptest! {
    /// Any text is refused with the one reason or answered as a canonical origin, accepted again unchanged.
    #[test]
    fn acs_17_6_account_service_origin_is_canonical_or_refused(issuer in service_text()) {
        match account_service_origin(&issuer) {
            Ok(service) => {
                let text = service.as_str();
                prop_assert!(
                    is_canonical_endpoint(text) || is_canonical_local_service(text),
                    "{issuer:?} answered {text:?}"
                );
                let again = accepted_service(text)?;
                prop_assert_eq!(again.as_str(), text);
            }
            Err(refusal) => prop_assert_eq!(
                refusal.reason(),
                "the account service must be https://host[:port], or http:// on localhost or 127.0.0.1"
            ),
        }
    }

    /// Over https a service is taken, or refused, exactly as a telemetry endpoint is.
    #[test]
    fn acs_17_6_account_service_over_https_is_taken_as_an_endpoint_is(issuer in service_text()) {
        let service = account_service_origin(&issuer).ok().map(|s| s.as_str().to_owned());
        let endpoint = telemetry_origin(&issuer).ok().map(|t| t.as_str().to_owned());
        prop_assert_eq!(service.filter(|text| text.starts_with("https:")), endpoint);
    }

    /// A well-formed service is answered in lower case without its final slash.
    #[test]
    fn acs_17_6_account_service_origin_folds_a_well_formed_service(issuer in valid_service()) {
        let expected = issuer.strip_suffix('/').unwrap_or(&issuer).to_ascii_lowercase();
        let service = accepted_service(&issuer)?;
        prop_assert_eq!(service.as_str(), expected.as_str());
    }

    /// Over http a host other than localhost and 127.0.0.1 is refused, and taken over https.
    #[test]
    fn acs_17_6_account_service_over_http_is_on_this_computer(host in endpoint_host(), port in endpoint_port()) {
        prop_assume!(!matches!(host.to_ascii_lowercase().as_str(), "localhost" | "127.0.0.1"));
        accepted_service(&format!("https://{host}{port}"))?;
        let issuer = format!("http://{host}{port}");
        prop_assert!(account_service_origin(&issuer).is_err());
    }

    /// The policy differs from the world's own in connect-src and form-action alone.
    #[test]
    fn acs_17_6_policy_with_a_service_differs_in_two_directives(uri in valid_world(), issuer in valid_service()) {
        let world = accepted_world(&uri)?;
        let service = accepted_service(&issuer)?;
        let plain = content_security_policy(&world);
        let policy = content_security_policy_with_account_service(&world, &service);
        let plain: Vec<&str> = plain.split("; ").collect();
        let policy: Vec<&str> = policy.split("; ").collect();
        prop_assert_eq!(policy.len(), plain.len());
        let changed: Vec<&str> = plain
            .iter()
            .zip(&policy)
            .filter(|(before, after)| before != after)
            .filter_map(|(before, _)| before.split(' ').next())
            .collect();
        prop_assert_eq!(changed, vec!["connect-src", "form-action"]);
    }

    /// connect-src names the page, the world's two origins and the service; form-action the service and Steam.
    #[test]
    fn acs_17_6_policy_with_a_service_names_exactly_its_sources(uri in valid_world(), issuer in valid_service()) {
        let world = accepted_world(&uri)?;
        let service = accepted_service(&issuer)?;
        let policy = content_security_policy_with_account_service(&world, &service);
        let http_origin = http_origin_of(world.as_str());
        prop_assert_eq!(
            sources_of(&policy, "connect-src")?,
            vec!["'self'", world.as_str(), http_origin.as_str(), service.as_str()]
        );
        prop_assert_eq!(
            sources_of(&policy, "form-action")?,
            vec![service.as_str(), STEAM_SIGN_IN_ORIGIN]
        );
    }

    /// Whatever text is accepted, it ends no directive and widens no source of the policy.
    #[test]
    fn acs_17_6_no_service_text_ends_or_widens_a_directive(issuer in service_text()) {
        if let Ok(service) = account_service_origin(&issuer) {
            prop_assert!(!service.as_str().contains([';', ',', '\'', '*']));
            prop_assert!(!service.as_str().contains(char::is_whitespace));
            let world = accepted_world("wss://friends.example.com:8443")?;
            let policy = content_security_policy_with_account_service(&world, &service);
            prop_assert_eq!(policy.matches(';').count(), GAME_POLICY_TEMPLATE.matches(';').count());
            prop_assert_eq!(
                sources_of(&policy, "form-action")?,
                vec![service.as_str(), STEAM_SIGN_IN_ORIGIN]
            );
        }
    }

    /// One forbidden character anywhere in an accepted service's host makes it refused.
    #[test]
    fn acs_17_6_account_service_origin_refuses_a_forbidden_character_in_the_host(
        host in endpoint_host(),
        port in endpoint_port(),
        bad in prop::sample::select(NOT_IN_A_HOST),
        at in any::<prop::sample::Index>(),
    ) {
        accepted_service(&format!("https://{host}{port}"))?;
        let cut = at.index(host.len() + 1);
        let issuer = format!("https://{}{bad}{}{port}", &host[..cut], &host[cut..]);
        prop_assert!(account_service_origin(&issuer).is_err(), "{issuer:?} was accepted");
    }

    /// The referrer policy sends the origin: under https not to http, under http always.
    #[test]
    fn acs_17_6_referrer_policy_follows_the_scheme(issuer in valid_service()) {
        let service = accepted_service(&issuer)?;
        let expected = if service.as_str().starts_with("https://") {
            "strict-origin-when-cross-origin"
        } else {
            "origin"
        };
        prop_assert_eq!(referrer_policy(&service), expected);
    }
}

/// What every document script starts with, up to the JSON string literal.
const SCRIPT_PREFIX: &str = "(()=>{const f=(o)=>{for(const v of Object.values(o))if(v&&typeof v===\"object\")f(v);return Object.freeze(o)};Object.defineProperty(globalThis,\"__MR_SHELL_CONFIG__\",{value:f(JSON.parse(";
/// What every document script ends with, after the JSON string literal.
const SCRIPT_SUFFIX: &str = ")),writable:false,configurable:false,enumerable:true})})();";

/// The JSON string literal between the script's fixed prefix and suffix, or None.
fn script_literal(script: &str) -> Option<&str> {
    script
        .strip_prefix(SCRIPT_PREFIX)?
        .strip_suffix(SCRIPT_SUFFIX)
}

/// The text a document script hands to JSON.parse, read back from its literal.
fn script_json(script: &str) -> Result<String, TestCaseError> {
    let literal = script_literal(script).ok_or_else(|| {
        TestCaseError::fail(format!(
            "{script:?} is not the prefix, a literal and the suffix"
        ))
    })?;
    serde_json::from_str::<String>(literal)
        .map_err(|e| TestCaseError::fail(format!("{literal:?} is not a JSON string: {e}")))
}

/// The game scheme's answer to `method` of `path` at Tauri's host.
fn game_answer(
    method: &str,
    path: &str,
    names: &[&str],
    policy: Option<&str>,
    allowlist: bool,
) -> Answer {
    let site = Site {
        scheme: GAME_SCHEME,
        host: "localhost",
        files: names,
        policy,
        allowlist,
    };
    answer_request(method, &format!("{GAME_SCHEME}://localhost{path}"), &site)
}

/// The status and file of the game scheme's answer to a GET of `path`.
fn status_and_file(path: &str, names: &[&str], policy: Option<&str>) -> (u16, Option<usize>) {
    let answer = game_answer("GET", path, names, policy, false);
    (answer.status, answer.file)
}

/// A site's policy, or none.
fn site_policy() -> impl Strategy<Value = Option<String>> {
    prop::option::of("[a-z' -]{1,12}")
}

fn method() -> impl Strategy<Value = &'static str> {
    prop::sample::select(vec!["GET", "POST"])
}

proptest! {
    /// Every answer of a site that asks carries the allowlist once, right after the permissions policy.
    #[test]
    fn rb_181_1_an_asking_site_answers_with_one_allowlist_after_the_permissions_policy(
        (files, path) in site_and_path(),
        policy in site_policy(),
        method in method(),
    ) {
        let names: Vec<&str> = files.iter().map(String::as_str).collect();
        let answer = game_answer(method, &path, &names, policy.as_deref(), true);
        let sent: Vec<&str> = answer.headers.iter().map(|(name, _)| *name).collect();
        let count = sent.iter().filter(|name| **name == "Connection-Allowlist").count();
        prop_assert_eq!(count, 1, "{:?}", sent);
        let before = sent.iter().position(|name| *name == "Permissions-Policy");
        let next = before
            .and_then(|at| answer.headers.get(at + 1))
            .map(|(name, value)| (*name, value.as_str()));
        prop_assert_eq!(next, Some(("Connection-Allowlist", connection_allowlist())), "{:?}", sent);
    }

    /// A site that does not ask gives the same answer without that one header.
    #[test]
    fn rb_181_1_a_site_that_does_not_ask_answers_the_same_without_the_allowlist(
        (files, path) in site_and_path(),
        policy in site_policy(),
        method in method(),
    ) {
        let names: Vec<&str> = files.iter().map(String::as_str).collect();
        let mut expected = game_answer(method, &path, &names, policy.as_deref(), true);
        expected.headers.retain(|(name, _)| *name != "Connection-Allowlist");
        let plain = game_answer(method, &path, &names, policy.as_deref(), false);
        prop_assert_eq!(plain, expected);
    }
}

proptest! {
    /// For any text the script is the fixed wrapper around a literal that parses back to the text.
    #[test]
    fn lpw_45_1_document_script_reads_back_for_any_text(s in document_text()) {
        let script = document_script(&s);
        prop_assert!(script.starts_with(SCRIPT_PREFIX), "{s:?} gave {script:?}");
        prop_assert!(script.ends_with(SCRIPT_SUFFIX), "{s:?} gave {script:?}");
        let back = script_json(&script)?;
        prop_assert_eq!(&back, &s);
    }

    /// For any text the script holds no <, no line or paragraph separator and no control character.
    #[test]
    fn lpw_45_1_document_script_cannot_end_its_element(s in document_text()) {
        let script = document_script(&s);
        prop_assert!(!script.contains('<'), "{s:?} gave {script:?}");
        prop_assert!(!script.contains('\u{2028}'), "{s:?} gave {script:?}");
        prop_assert!(!script.contains('\u{2029}'), "{s:?} gave {script:?}");
        prop_assert!(!script.chars().any(|c| c < ' '), "{s:?} gave {script:?}");
    }

    /// The script of a private document defines exactly that private document, whatever the uri and db.
    #[test]
    fn lpw_45_1_document_script_of_a_private_document_is_private(uri in document_text(), db in document_text()) {
        let script = document_script(&private_document(&uri, &db));
        let json = script_json(&script)?;
        let doc: Document = serde_json::from_str(&json)
            .map_err(|e| TestCaseError::fail(format!("{json:?} is not the document: {e}")))?;
        prop_assert_eq!(doc.connection.kind.as_str(), "private");
        prop_assert_eq!(doc.host.as_str(), "desktop");
        prop_assert_eq!(&doc.connection.uri, &uri);
        prop_assert_eq!(&doc.connection.db, &db);
    }

    /// A GET at the app's host answers 200 with exactly the file served_file names, else 404 with none.
    #[test]
    fn lpw_45_1_answer_request_serves_what_served_file_names((files, path) in site_and_path()) {
        prop_assume!(!path.contains(['?', '#']));
        let names: Vec<&str> = files.iter().map(String::as_str).collect();
        let expected = served_file(&path, &names);
        let (status, file) = status_and_file(&path, &names, Some("p"));
        prop_assert_eq!(status, if expected.is_some() { 200 } else { 404 }, "path {:?}", path);
        prop_assert_eq!(file, expected, "path {:?}", path);
    }

    /// No escaping path is answered at the app's host.
    #[test]
    fn lpw_45_1_answer_request_refuses_escaping_paths((files, path) in site_and_escaping_path()) {
        let names: Vec<&str> = files.iter().map(String::as_str).collect();
        let (status, file) = status_and_file(&path, &names, Some("p"));
        prop_assert_eq!(status, 404, "path {:?}", path);
        prop_assert_eq!(file, None, "path {:?}", path);
    }

    /// A site with no policy answers 404 to every path, listed or not.
    #[test]
    fn lpw_45_1_answer_request_without_a_policy_answers_nothing((files, path) in site_and_path()) {
        let names: Vec<&str> = files.iter().map(String::as_str).collect();
        let (status, file) = status_and_file(&path, &names, None);
        prop_assert_eq!(status, 404, "path {:?}", path);
        prop_assert_eq!(file, None, "path {:?}", path);
    }
}

/// Times since the last overlay request: none, around the gap, or anything.
fn since_last() -> impl Strategy<Value = Option<u64>> {
    prop_oneof![
        Just(None),
        (0u64..2 * OPEN_OVERLAY_GAP_MS).prop_map(Some),
        any::<u64>().prop_map(Some),
    ]
}

/// Characters `str::trim` removes, ASCII and not.
const TRIMMED: &[char] = &[' ', '\t', '\n', '\r', '\u{a0}', '\u{2003}', '\u{3000}'];

fn trimmed_run() -> impl Strategy<Value = String> {
    prop::collection::vec(prop::sample::select(TRIMMED), 0..4)
        .prop_map(|cs| cs.into_iter().collect())
}

proptest! {
    /// Without Steam no request is passed on, whatever the overlay and the time.
    #[test]
    fn lpw_45_1_overlay_open_never_without_steam(overlay_open in any::<bool>(), since in since_last()) {
        prop_assert!(!overlay_open_allowed(false, overlay_open, since), "open {} since {:?}", overlay_open, since);
    }

    /// While the overlay is open no request is passed on, whatever Steam and the time.
    #[test]
    fn lpw_45_1_overlay_open_never_while_open(steam in any::<bool>(), since in since_last()) {
        prop_assert!(!overlay_open_allowed(steam, true, since), "steam {} since {:?}", steam, since);
    }

    /// With Steam and the overlay closed a request is passed on exactly when none came within the gap.
    #[test]
    fn lpw_45_1_overlay_open_with_steam_follows_the_gap(since in since_last()) {
        prop_assert_eq!(
            overlay_open_allowed(true, false, since),
            since.is_none_or(|ms| ms >= OPEN_OVERLAY_GAP_MS),
            "since {:?}", since
        );
    }

    /// Any id from 1 to u32::MAX, in decimal with trimmed whitespace around it, reads back.
    #[test]
    fn lpw_45_1_steam_app_id_reads_any_id(id in 1u32..=u32::MAX, before in trimmed_run(), after in trimmed_run()) {
        let text = format!("{before}{id}{after}");
        prop_assert_eq!(steam_app_id(&text), Some(id), "text {:?}", text);
    }

    /// A character that is neither an ASCII digit nor whitespace makes any text no id.
    #[test]
    fn lpw_45_1_steam_app_id_refuses_a_foreign_character(
        before in prop_oneof![any::<String>(), "[0-9]{0,6}"],
        bad in any::<char>().prop_filter("neither a digit nor whitespace", |c| !c.is_ascii_digit() && !c.is_whitespace()),
        after in prop_oneof![any::<String>(), "[0-9]{0,6}"],
    ) {
        let text = format!("{before}{bad}{after}");
        prop_assert_eq!(steam_app_id(&text), None, "text {:?}", text);
    }

    /// More than ten digits is never an id, even when the value would fit.
    #[test]
    fn lpw_45_1_steam_app_id_refuses_more_than_ten_digits(digits in "[0-9]{11,30}") {
        prop_assert_eq!(steam_app_id(&digits), None, "text {:?}", digits);
    }

    /// For any text it answers without panicking, and an id is always the trimmed 1 to 10 digits' value.
    #[test]
    fn lpw_45_1_steam_app_id_answers_any_text(text in prop_oneof![any::<String>(), r"\s{0,2}[0-9]{0,12}\s{0,2}"]) {
        if let Some(id) = steam_app_id(&text) {
            let digits = text.trim();
            prop_assert!(id >= 1, "text {:?} gave {}", text, id);
            prop_assert!((1..=10).contains(&digits.len()), "text {:?} gave {}", text, id);
            prop_assert!(digits.bytes().all(|b| b.is_ascii_digit()), "text {:?} gave {}", text, id);
            prop_assert_eq!(digits.parse::<u64>().ok(), Some(u64::from(id)), "text {:?}", text);
        }
    }
}
