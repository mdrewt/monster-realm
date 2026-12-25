//! The Tauri app's own rules: which address is a window's own page, the world a typed address
//! opens, the profile directory a start names, and when a relayed Shift+Tab is passed on to Steam.

use std::ffi::OsString;
use std::iter::empty;
use std::path::PathBuf;
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Duration;

use monster_realm_desktop::OverlayGate;
use monster_realm_desktop::{
    is_own_url, page_url, user_data_dir, world_for, Entry, APP_HOST, GAME_LABEL, LAUNCHER_LABEL,
};
use proptest::prelude::*;
use serde::de::value::{Error as ValueError, MapDeserializer, SeqDeserializer};
use serde::de::{Deserialize, Deserializer, IntoDeserializer, Visitor};
use shell_core::OPEN_OVERLAY_GAP_MS;
use shell_core::{
    content_security_policy, document_script, private_document, world_origin, GAME_SCHEME,
    LAUNCHER_SCHEME,
};

/// Both of the app's schemes.
const SCHEMES: [&str; 2] = [GAME_SCHEME, LAUNCHER_SCHEME];

/// The scheme of the pair that is not `scheme`.
fn other_scheme(scheme: &str) -> &'static str {
    if scheme == GAME_SCHEME {
        LAUNCHER_SCHEME
    } else {
        GAME_SCHEME
    }
}

/// Fails once, naming every address whose answer is not `expected`.
fn check_own(urls: &[String], scheme: &str, webview2: bool, expected: bool) {
    let wrong: Vec<&String> = urls
        .iter()
        .filter(|url| is_own_url(url, scheme, webview2) != expected)
        .collect();
    assert!(
        wrong.is_empty(),
        "on scheme {scheme:?} (webview2 {webview2}) these should be own = {expected}: {wrong:?}"
    );
}

/// Addresses no window owns in either mode.
fn never_own(scheme: &str) -> Vec<String> {
    let other = other_scheme(scheme);
    vec![
        String::new(),
        "not a url".to_owned(),
        "about:blank".to_owned(),
        "data:text/html,x".to_owned(),
        format!("blob:{scheme}://localhost/x"),
        "file:///".to_owned(),
        "https://example.com/".to_owned(),
        format!("{other}://localhost/"),
        format!("http://{other}.localhost/"),
    ]
}

#[test]
fn lpw_45_1_the_app_host_and_window_labels() {
    assert_eq!(APP_HOST, "localhost");
    assert_eq!(GAME_LABEL, "game");
    assert_eq!(LAUNCHER_LABEL, "launcher");
}

/// A window on a scheme loads that scheme's root at the app's host.
#[test]
fn lpw_45_1_page_url_is_the_root_at_localhost() {
    assert_eq!(page_url("mr"), "mr://localhost/");
    assert_eq!(page_url("mr-shell"), "mr-shell://localhost/");
}

/// The page a window loads is its own.
#[test]
fn lpw_45_1_page_url_is_own() {
    for scheme in SCHEMES {
        let url = page_url(scheme);
        assert!(is_own_url(&url, scheme, false), "{url:?} on {scheme:?}");
    }
}

/// Any path, query or fragment on the scheme at localhost is own (positive control).
#[test]
fn lpw_45_1_own_url_accepts_the_app_page() {
    for scheme in SCHEMES {
        let own = vec![
            format!("{scheme}://localhost/"),
            format!("{scheme}://localhost"),
            format!("{scheme}://localhost/index.html"),
            format!("{scheme}://localhost/assets/a.js?v=1#f"),
            format!("{scheme}://localhost/..%2fx"),
        ];
        check_own(&own, scheme, false, true);
    }
}

/// Another host, letter case, port, userinfo or scheme is not the app's page.
#[test]
fn lpw_45_1_own_url_refuses_lookalikes() {
    for scheme in SCHEMES {
        let mut foreign = vec![
            format!("{scheme}://LOCALHOST/"),
            format!("{scheme}://Localhost/"),
            format!("{scheme}://localhost.evil/"),
            format!("{scheme}://evil.localhost/"),
            format!("{scheme}://app/"),
            format!("{scheme}:///index.html"),
            format!("{scheme}:/index.html"),
            format!("{scheme}://localhost:1/"),
            format!("{scheme}://localhost:443/"),
            format!("{scheme}://u@localhost/"),
            format!("{scheme}://u:p@localhost/"),
            format!("{scheme}://:p@localhost/"),
            format!("http://{scheme}.localhost/"),
            "http://localhost/".to_owned(),
        ];
        foreign.extend(never_own(scheme));
        check_own(&foreign, scheme, false, false);
    }
}

/// Under WebView2 the page is http://<scheme>.localhost, with any path (positive control).
#[test]
fn lpw_45_1_own_url_accepts_the_webview2_page() {
    for scheme in SCHEMES {
        let own = vec![
            format!("http://{scheme}.localhost/"),
            format!("http://{scheme}.localhost/index.html?x=1#f"),
            format!("http://{scheme}.localhost:80/"),
        ];
        check_own(&own, scheme, true, true);
    }
}

/// Under WebView2 the custom-scheme form, https, another port, userinfo or host is not own.
#[test]
fn lpw_45_1_own_url_refuses_lookalikes_under_webview2() {
    for scheme in SCHEMES {
        let mut foreign = vec![
            format!("https://{scheme}.localhost/"),
            format!("{scheme}://localhost/"),
            "http://localhost/".to_owned(),
            format!("http://{scheme}.localhost:8080/"),
            format!("http://{scheme}.localhost:443/"),
            format!("http://u@{scheme}.localhost/"),
            format!("http://u:p@{scheme}.localhost/"),
            format!("http://{scheme}.localhost.evil/"),
            format!("http://evil.{scheme}.localhost/"),
            format!("blob:http://{scheme}.localhost/x"),
        ];
        foreign.extend(never_own(scheme));
        check_own(&foreign, scheme, true, false);
    }
}

/// Addresses that cover every world_origin answer: accepted, each refusal, and odd text.
const WORLD_URIS: &[&str] = &[
    "ws://127.0.0.1:3000/",
    "wss://Example.COM:443/path",
    "ws://localhost",
    "ws://[::1]:3000/",
    "http://127.0.0.1:3000/",
    "ws://h:0/",
    "ws://h:/",
    "ws://a b/",
    "",
];

/// Database names, including ones the client's resolver would refuse.
const WORLD_DBS: &[&str] = &[
    "mr-desktop-e2e",
    "",
    "my world",
    "a</script>b",
    "\"},\"kind\":\"official",
];

/// world_for is world_origin's refusal, or the policy for its origin and the script of the private document.
fn check_world(uri: &str, db: &str) -> Result<(), String> {
    match (world_origin(uri), world_for(uri, db, false)) {
        (Err(refusal), Err(reason)) => {
            if reason == refusal.reason() {
                Ok(())
            } else {
                Err(format!(
                    "refused with {reason:?}, expected {:?}",
                    refusal.reason()
                ))
            }
        }
        (Ok(origin), Ok(world)) => {
            let policy = content_security_policy(&origin);
            let script = document_script(&private_document(uri, db));
            if world.policy != policy {
                Err(format!("policy {:?}, expected {policy:?}", world.policy))
            } else if world.script != script {
                Err(format!("script {:?}, expected {script:?}", world.script))
            } else {
                Ok(())
            }
        }
        (Err(refusal), Ok(_)) => Err(format!("accepted, expected {:?}", refusal.reason())),
        (Ok(_), Err(reason)) => Err(format!("refused with {reason:?}, expected a world")),
    }
}

#[test]
fn lpw_45_1_world_for_follows_world_origin() {
    let failures: Vec<String> = WORLD_URIS
        .iter()
        .flat_map(|uri| WORLD_DBS.iter().map(move |db| (*uri, *db)))
        .filter_map(|(uri, db)| {
            check_world(uri, db)
                .err()
                .map(|why| format!("uri {uri:?} db {db:?}: {why}"))
        })
        .collect();
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// A loopback world opens (positive control for the refusals).
#[test]
fn lpw_45_1_world_for_opens_a_loopback_world() {
    let uri = "ws://127.0.0.1:3000/";
    match world_for(uri, "mr-desktop-e2e", false) {
        Ok(world) => {
            assert!(
                world
                    .policy
                    .contains("connect-src 'self' ws://127.0.0.1:3000 http://127.0.0.1:3000;"),
                "policy {:?}",
                world.policy
            );
            assert_eq!(
                world.script,
                document_script(&private_document(uri, "mr-desktop-e2e"))
            );
        }
        Err(reason) => panic!("{uri:?} was refused: {reason}"),
    }
}

/// An IPv6 address is refused with a reason that says to use a name.
#[test]
fn lpw_45_1_world_for_refuses_an_ipv6_address() {
    match world_for("ws://[::1]:3000/", "mr-desktop-e2e", false) {
        Ok(_) => panic!("an IPv6 address was accepted"),
        Err(reason) => assert!(reason.contains("IPv6"), "reason {reason:?}"),
    }
}

/// A db the client's resolver would refuse is still a world here, and its script holds no <.
#[test]
fn lpw_45_1_world_for_accepts_any_db_text() {
    for db in ["my world", "a</script>b"] {
        match world_for("ws://127.0.0.1:3000/", db, false) {
            Ok(world) => assert!(!world.script.contains('<'), "db {db:?}: {:?}", world.script),
            Err(reason) => panic!("db {db:?} was refused: {reason}"),
        }
    }
}

/// Why this app opens no address that carries a fingerprint.
const PINNED_REASON: &str =
    "this app cannot check a server's certificate fingerprint; join this server with the app that can";

/// An address with a fingerprint is refused with the one reason, whatever its uri and db.
#[test]
fn lpw_18_3_world_for_refuses_every_pinned_address() {
    for uri in WORLD_URIS {
        for db in WORLD_DBS {
            assert_eq!(
                world_for(uri, db, true).err(),
                Some(PINNED_REASON),
                "uri {uri:?} db {db:?}"
            );
        }
    }
}

/// Without a fingerprint the same TLS address opens: the pin alone is the refusal's cause.
#[test]
fn lpw_18_3_world_for_opens_the_same_address_without_a_pin() {
    let uri = "wss://203.0.113.5:24000";
    assert_eq!(world_for(uri, "realm_x", true).err(), Some(PINNED_REASON));
    match world_for(uri, "realm_x", false) {
        Ok(world) => assert_eq!(
            world.script,
            document_script(&private_document(uri, "realm_x"))
        ),
        Err(reason) => panic!("{uri:?} was refused: {reason}"),
    }
}

/// One value of the launcher's message, read as a JSON value is.
#[derive(Clone, Copy, Debug)]
enum Member {
    Text(&'static str),
    Null,
    Bool(bool),
    Number(u64),
    List,
    Map,
}

impl<'de> IntoDeserializer<'de, ValueError> for Member {
    type Deserializer = Self;

    fn into_deserializer(self) -> Self {
        self
    }
}

impl<'de> Deserializer<'de> for Member {
    type Error = ValueError;

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, ValueError> {
        match self {
            Member::Text(text) => visitor.visit_str(text),
            Member::Null => visitor.visit_unit(),
            Member::Bool(value) => visitor.visit_bool(value),
            Member::Number(value) => visitor.visit_u64(value),
            Member::List => visitor.visit_seq(SeqDeserializer::new(empty::<Member>())),
            Member::Map => visitor.visit_map(MapDeserializer::new(empty::<(Member, Member)>())),
        }
    }

    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, ValueError> {
        match self {
            Member::Null => visitor.visit_none(),
            present => visitor.visit_some(present),
        }
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
        bytes byte_buf unit unit_struct newtype_struct seq tuple
        tuple_struct map struct enum identifier ignored_any
    }
}

/// The address the entry tests send.
const ENTRY_URI: &str = "wss://203.0.113.5:24000";

/// The entry the launcher's message holds: the address, a database and the members in `more`.
fn entry(more: &[(&'static str, Member)]) -> Result<Entry, ValueError> {
    let mut members = vec![
        ("uri", Member::Text(ENTRY_URI)),
        ("db", Member::Text("realm_x")),
    ];
    members.extend_from_slice(more);
    Entry::deserialize(MapDeserializer::new(members.into_iter()))
}

/// A fingerprint, and what else a `fingerprint` member can hold.
const FINGERPRINTS: [Member; 8] = [
    Member::Text("a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4"),
    Member::Text(""),
    Member::Null,
    Member::Bool(false),
    Member::Bool(true),
    Member::Number(0),
    Member::List,
    Member::Map,
];

/// An entry with no `fingerprint` member is not pinned, and its address opens.
#[test]
fn lpw_18_3_entry_without_a_fingerprint_is_not_pinned() {
    let entry = entry(&[]).expect("an address and a database are an entry");
    assert_eq!(entry.uri, ENTRY_URI);
    assert_eq!(entry.db, "realm_x");
    assert!(!entry.pinned);
    assert!(world_for(&entry.uri, &entry.db, entry.pinned).is_ok());
}

/// A `fingerprint` member pins the entry whatever it holds, and its address is refused.
#[test]
fn lpw_18_3_entry_with_any_fingerprint_member_is_pinned_and_refused() {
    for held in FINGERPRINTS {
        match entry(&[("fingerprint", held)]) {
            Ok(entry) => {
                assert!(entry.pinned, "fingerprint {held:?}");
                assert_eq!(
                    world_for(&entry.uri, &entry.db, entry.pinned).err(),
                    Some(PINNED_REASON),
                    "fingerprint {held:?}"
                );
            }
            Err(error) => panic!("fingerprint {held:?} was not read: {error}"),
        }
    }
}

/// A member the entry does not know is an error, never dropped.
#[test]
fn lpw_18_3_entry_refuses_an_unknown_member() {
    for name in ["extra", "pinned", "Fingerprint"] {
        assert!(
            entry(&[(name, Member::Text("x"))]).is_err(),
            "member {name:?}"
        );
    }
}

proptest! {
    /// For any uri and db, world_for agrees with world_origin, policy and document_script.
    #[test]
    fn lpw_45_1_world_for_follows_world_origin_for_any_text(
        uri in prop_oneof![
            any::<String>(),
            r"[wW][sS][sS]?://[a-zA-Z0-9]{1,5}(\.[a-zA-Z0-9-]{1,5}){0,4}(:[0-9]{1,6})?(/.{0,5})?",
        ],
        db in any::<String>(),
    ) {
        let checked = check_world(&uri, &db);
        prop_assert!(checked.is_ok(), "uri {:?} db {:?}: {:?}", uri, db, checked);
    }
}

fn args(list: &[&str]) -> Vec<OsString> {
    list.iter().map(|a| OsString::from(*a)).collect()
}

fn some_dir(dir: &str) -> Option<PathBuf> {
    Some(PathBuf::from(dir))
}

/// The value of a --user-data-dir= argument is the profile directory.
#[test]
fn lpw_45_1_user_data_dir_reads_the_argument() {
    assert_eq!(
        user_data_dir(args(&["app", "--user-data-dir=/tmp/a"])),
        some_dir("/tmp/a")
    );
    assert_eq!(
        user_data_dir(args(&["--user-data-dir=/my dir/x=y"])),
        some_dir("/my dir/x=y")
    );
}

/// No argument, or only other arguments, names no directory.
#[test]
fn lpw_45_1_user_data_dir_is_none_without_the_argument() {
    assert_eq!(user_data_dir(Vec::<OsString>::new()), None);
    assert_eq!(user_data_dir(args(&["app", "--other=/a"])), None);
}

/// The last non-empty value wins.
#[test]
fn lpw_45_1_user_data_dir_takes_the_last_non_empty_value() {
    assert_eq!(
        user_data_dir(args(&["--user-data-dir=/a", "--user-data-dir=/b"])),
        some_dir("/b")
    );
    assert_eq!(
        user_data_dir(args(&["--user-data-dir=/a", "--user-data-dir="])),
        some_dir("/a")
    );
    assert_eq!(user_data_dir(args(&["--user-data-dir="])), None);
}

/// Only the exact --user-data-dir= form counts.
#[test]
fn lpw_45_1_user_data_dir_ignores_other_forms() {
    assert_eq!(user_data_dir(args(&["--user-data-dir", "/a"])), None);
    assert_eq!(user_data_dir(args(&["--user-data-dirx=/a"])), None);
    assert_eq!(user_data_dir(args(&["--USER-DATA-DIR=/a"])), None);
    assert_eq!(
        user_data_dir(args(&[
            "--user-data-dir=/a",
            "--user-data-dirx=/b",
            "--user-data-dir",
            "/c"
        ])),
        some_dir("/a")
    );
}

/// An argument that is not UTF-8 is ignored, even when it comes last.
#[cfg(unix)]
#[test]
fn lpw_45_1_user_data_dir_ignores_an_argument_that_is_not_utf8() {
    use std::os::unix::ffi::OsStringExt;
    let bad = OsString::from_vec(b"--user-data-dir=/\xff".to_vec());
    assert_eq!(
        user_data_dir(vec![OsString::from("--user-data-dir=/a"), bad.clone()]),
        some_dir("/a")
    );
    assert_eq!(user_data_dir(vec![bad]), None);
}

/// How long the gap test waits between two polls.
const POLL: Duration = Duration::from_millis(50);
/// At most this many polls (five seconds of sleeping) before the gap counts as never ending.
const MAX_POLLS: u32 = 100;

/// Without Steam no request is passed on, however often it is asked or whatever the overlay does.
#[test]
fn lpw_45_1_overlay_gate_without_steam_passes_nothing() {
    let gate = OverlayGate::new(false);
    assert!(!gate.ask(), "first ask");
    assert!(!gate.ask(), "second ask");
    gate.set_open(false);
    assert!(!gate.ask(), "ask after the overlay closed");
}

/// With Steam the first request is passed on and an immediate second falls inside the gap.
#[test]
fn lpw_45_1_overlay_gate_passes_the_first_and_refuses_an_immediate_second() {
    let gate = OverlayGate::new(true);
    assert!(gate.ask(), "first ask");
    assert!(!gate.ask(), "immediate second ask");
}

/// While Steam's overlay is open no request is passed on; once it closes one is.
#[test]
fn lpw_45_1_overlay_gate_refuses_while_the_overlay_is_open() {
    let gate = OverlayGate::new(true);
    gate.set_open(true);
    assert!(!gate.ask(), "ask while open");
    assert!(!gate.ask(), "second ask while open");
    gate.set_open(false);
    assert!(gate.ask(), "ask after the overlay closed");
}

/// A request refused because the overlay is open starts no gap.
#[test]
fn lpw_45_1_overlay_gate_refusal_while_open_starts_no_gap() {
    let gate = OverlayGate::new(true);
    gate.set_open(true);
    assert!(!gate.ask(), "ask while open");
    gate.set_open(false);
    assert!(gate.ask(), "ask at once after the overlay closed");
}

/// Half the gap after a passed request the gate still refuses (a sleep is never shorter than asked).
#[test]
fn lpw_45_1_overlay_gate_still_refuses_half_a_gap_later() {
    let gate = OverlayGate::new(true);
    assert!(gate.ask(), "first ask");
    thread::sleep(Duration::from_millis(OPEN_OVERLAY_GAP_MS / 2));
    assert!(!gate.ask(), "ask half a gap later");
}

/// The gap ends: polled requests are refused at first and one is passed on again later.
#[test]
fn lpw_45_1_overlay_gate_passes_again_after_the_gap() {
    let gate = OverlayGate::new(true);
    assert!(gate.ask(), "first ask");
    assert!(!gate.ask(), "the poll right after falls inside the gap");
    let mut reopened = false;
    for _ in 0..MAX_POLLS {
        thread::sleep(POLL);
        if gate.ask() {
            reopened = true;
            break;
        }
    }
    assert!(
        reopened,
        "no request was passed on within {MAX_POLLS} polls of {POLL:?}"
    );
}

/// Requests from many threads at once pass exactly one on.
#[test]
fn lpw_45_1_overlay_gate_passes_one_of_simultaneous_asks() {
    const THREADS: usize = 8;
    let gate = Arc::new(OverlayGate::new(true));
    let start = Arc::new(Barrier::new(THREADS));
    let askers: Vec<_> = (0..THREADS)
        .map(|_| {
            let gate = Arc::clone(&gate);
            let start = Arc::clone(&start);
            thread::spawn(move || {
                start.wait();
                gate.ask()
            })
        })
        .collect();
    let passed = askers
        .into_iter()
        .map(|asker| asker.join().expect("an asking thread panicked"))
        .filter(|passed| *passed)
        .count();
    assert_eq!(
        passed, 1,
        "requests passed on of {THREADS} simultaneous asks"
    );
}

fn assert_send_sync<T: Send + Sync>() {}

/// The gate can be shared with Steam's callback thread.
#[test]
fn lpw_45_1_overlay_gate_is_send_and_sync() {
    assert_send_sync::<OverlayGate>();
}
