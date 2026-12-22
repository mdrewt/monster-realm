//! The Tauri app's own rules: which address is a window's own page, the world a typed address
//! opens, and the profile directory a start names.

use std::ffi::OsString;
use std::path::PathBuf;

use monster_realm_desktop::{
    is_own_url, page_url, user_data_dir, world_for, APP_HOST, GAME_LABEL, LAUNCHER_LABEL,
};
use proptest::prelude::*;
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
    match (world_origin(uri), world_for(uri, db)) {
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
    match world_for(uri, "mr-desktop-e2e") {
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
    match world_for("ws://[::1]:3000/", "mr-desktop-e2e") {
        Ok(_) => panic!("an IPv6 address was accepted"),
        Err(reason) => assert!(reason.contains("IPv6"), "reason {reason:?}"),
    }
}

/// A db the client's resolver would refuse is still a world here, and its script holds no <.
#[test]
fn lpw_45_1_world_for_accepts_any_db_text() {
    for db in ["my world", "a</script>b"] {
        match world_for("ws://127.0.0.1:3000/", db) {
            Ok(world) => assert!(!world.script.contains('<'), "db {db:?}: {:?}", world.script),
            Err(reason) => panic!("db {db:?} was refused: {reason}"),
        }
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
