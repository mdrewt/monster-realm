//! The shared vector files (../vectors), run against the native crate. The electron package runs
//! the files of the functions the wasm build exports against that build
//! (desktop/electron/src/core.test.ts); document_script, overlay_open and steam_app_id are run
//! here only.

use serde_json::Value;
use shell_core::official_document;
use shell_core::{
    account_service_origin, content_security_policy_with_account_service, referrer_policy,
    STEAM_SIGN_IN_ORIGIN,
};
use shell_core::{
    answer_request, bundle_file_refusal, connection_allowlist, document_script,
    external_open_allowed, Site, OPEN_EXTERNAL_GAP_MS,
};
use shell_core::{
    content_security_policy, content_type, external_allowed, launcher_policy, permissions_policy,
    pinned_document, private_document, saved_file_refusal, served_file, world_origin,
};
use shell_core::{content_security_policy_with_telemetry, telemetry_origin};
use shell_core::{overlay_open_allowed, steam_app_id, OPEN_OVERLAY_GAP_MS};

/// Runs every case of a vector file and fails once, listing every failing case by name.
fn check_all(text: &str, run: impl Fn(&Value) -> Result<(), String>) {
    let parsed: Value = serde_json::from_str(text).expect("the vector file is JSON");
    let cases = parsed.as_array().expect("the vector file is an array");
    assert!(!cases.is_empty(), "the vector file holds no case");
    let failures: Vec<String> = cases
        .iter()
        .filter_map(|case| {
            run(case)
                .err()
                .map(|why| format!("{}: {why}", case["name"]))
        })
        .collect();
    assert!(
        failures.is_empty(),
        "{} of {} case(s) failed:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n")
    );
}

fn text<'a>(case: &'a Value, key: &str) -> Result<&'a str, String> {
    case[key]
        .as_str()
        .ok_or_else(|| format!("the case has no text field {key}"))
}

/// `expect` as an optional string: JSON null or a string, anything else is a malformed case.
fn optional_text(case: &Value) -> Result<Option<&str>, String> {
    match &case["expect"] {
        Value::Null => Ok(None),
        Value::String(s) => Ok(Some(s.as_str())),
        other => Err(format!("malformed expect {other}")),
    }
}

fn compare<T: PartialEq + std::fmt::Debug>(expected: T, got: T) -> Result<(), String> {
    if expected == got {
        Ok(())
    } else {
        Err(format!("expected {expected:?}, got {got:?}"))
    }
}

/// The app scheme answers only listed, typed, non-config files, byte for byte.
#[test]
fn lpw_11_4_served_file_vectors() {
    check_all(include_str!("../vectors/served_file.json"), |case| {
        let files = case["files"]
            .as_array()
            .ok_or("the case has no files")?
            .iter()
            .map(|f| f.as_str().ok_or("a file name is not text"))
            .collect::<Result<Vec<&str>, _>>()?;
        let expected = match &case["expect"] {
            Value::Null => None,
            other => Some(
                other
                    .as_u64()
                    .and_then(|i| usize::try_from(i).ok())
                    .ok_or_else(|| format!("malformed expect {other}"))?,
            ),
        };
        compare(expected, served_file(text(case, "path")?, &files))
    });
}

/// Content types come from the exact lower-case extension, and nothing else is served.
#[test]
fn lpw_11_4_content_type_vectors() {
    check_all(include_str!("../vectors/content_type.json"), |case| {
        compare(optional_text(case)?, content_type(text(case, "file")?))
    });
}

/// A world's origin is canonical or refused with the exact reason.
#[test]
fn lpw_11_3_world_origin_vectors() {
    check_all(include_str!("../vectors/world_origin.json"), |case| {
        let expect = &case["expect"];
        let expected: Result<&str, &str> =
            match (expect["origin"].as_str(), expect["refused"].as_str()) {
                (Some(origin), None) => Ok(origin),
                (None, Some(reason)) => Err(reason),
                _ => return Err(format!("malformed expect {expect}")),
            };
        let answer = world_origin(text(case, "uri")?);
        let got = answer.as_ref().map(|o| o.as_str()).map_err(|r| r.reason());
        compare(expected, got)
    });
}

/// The policy file: worlds without telemetry, worlds with an endpoint, refused endpoints, and
/// account services with and without a world.
const POLICY_VECTORS: &str = include_str!("../vectors/policy.json");

/// The one reason every refused account service is given.
const SERVICE_REFUSED: &str =
    "the account service must be https://host[:port], or http:// on localhost or 127.0.0.1";

fn names_a_service(case: &Value) -> bool {
    case["account_service"].is_string()
}

/// An account service is written again as its origin with its referrer policy, and a browser
/// page's policy names it; anything else is refused with the one reason.
#[test]
fn acs_17_6_account_service_vectors() {
    check_all(POLICY_VECTORS, |case| {
        if !names_a_service(case) {
            return Ok(());
        }
        let answer = account_service_origin(text(case, "account_service")?);
        if case["refused"] == Value::Bool(true) {
            return match answer {
                Ok(accepted) => Err(format!("accepted as {:?}", accepted.as_str())),
                Err(refusal) => compare(SERVICE_REFUSED, refusal.reason()),
            };
        }
        let service = answer.map_err(|r| format!("the service was refused: {}", r.reason()))?;
        compare(text(case, "origin")?, service.as_str())?;
        compare(text(case, "referrer")?, referrer_policy(&service))?;
        if case["uri"].is_null() {
            return Ok(());
        }
        let origin = world_origin(text(case, "uri")?)
            .map_err(|r| format!("the uri was refused: {}", r.reason()))?;
        let policy = content_security_policy_with_account_service(&origin, &service);
        compare(text(case, "expect")?, policy.as_str())
    });
}

/// The policy file really holds refused services, accepted ones, and ones with a world.
#[test]
fn acs_17_6_policy_vectors_hold_account_service_cases() {
    let parsed: Value = serde_json::from_str(POLICY_VECTORS).expect("the vector file is JSON");
    let cases = parsed.as_array().expect("the vector file is an array");
    let (refused, accepted): (Vec<&Value>, Vec<&Value>) = cases
        .iter()
        .filter(|case| names_a_service(case))
        .partition(|case| case["refused"] == Value::Bool(true));
    let worlds = accepted.iter().filter(|case| case["uri"].is_string());
    assert!(refused.len() >= 30, "{} refused case(s)", refused.len());
    assert!(accepted.len() >= 11, "{} accepted", accepted.len());
    assert!(worlds.count() >= 4, "cases with a world");
}

/// Steam's sign-in origin is the one a sign-in is redirected to.
#[test]
fn acs_17_6_steam_sign_in_origin() {
    assert_eq!(STEAM_SIGN_IN_ORIGIN, "https://steamcommunity.com");
}

/// The game page's policy names its world, and the telemetry endpoint a case gives, in
/// connect-src; a refused endpoint has no policy; the launcher's connects nowhere.
#[test]
fn lpw_11_3_policy_vectors() {
    check_all(POLICY_VECTORS, |case| {
        if names_a_service(case) {
            return Ok(());
        }
        if case["refused"] == Value::Bool(true) {
            return match telemetry_origin(text(case, "telemetry")?) {
                Ok(accepted) => Err(format!("accepted as {:?}", accepted.as_str())),
                Err(refusal) if refusal.reason().is_empty() => Err("refused with no reason".into()),
                Err(_) => Ok(()),
            };
        }
        let expected = text(case, "expect")?;
        let got = if case["launcher"] == Value::Bool(true) {
            launcher_policy().to_owned()
        } else {
            let origin = world_origin(text(case, "uri")?)
                .map_err(|r| format!("the uri was refused: {}", r.reason()))?;
            if case["telemetry"].is_null() {
                content_security_policy(&origin)
            } else {
                let telemetry = telemetry_origin(text(case, "telemetry")?)
                    .map_err(|r| format!("the endpoint was refused: {}", r.reason()))?;
                content_security_policy_with_telemetry(&origin, &telemetry)
            }
        };
        compare(expected, got.as_str())
    });
}

/// The policy file really holds telemetry cases and refused ones beside the four without telemetry.
#[test]
fn lpw_16_4_policy_vectors_hold_telemetry_and_refused_cases() {
    let parsed: Value = serde_json::from_str(POLICY_VECTORS).expect("the vector file is JSON");
    let cases = parsed.as_array().expect("the vector file is an array");
    let (with, without): (Vec<&Value>, Vec<&Value>) = cases
        .iter()
        .filter(|case| !names_a_service(case))
        .partition(|case| case["telemetry"].is_string());
    let (refused, accepted): (Vec<&Value>, Vec<&Value>) = with
        .into_iter()
        .partition(|case| case["refused"] == Value::Bool(true));
    assert_eq!(without.len(), 4, "cases without telemetry");
    assert!(accepted.len() >= 7, "{} telemetry case(s)", accepted.len());
    assert!(refused.len() >= 25, "{} refused case(s)", refused.len());
}

/// The original worlds' policies come from content_security_policy alone and name no endpoint.
#[test]
fn lpw_16_4_policy_without_telemetry_is_unchanged() {
    let parsed: Value = serde_json::from_str(POLICY_VECTORS).expect("the vector file is JSON");
    let cases = parsed.as_array().expect("the vector file is an array");
    let mut worlds = 0;
    for case in &cases[..4] {
        let expected = text(case, "expect").expect("an original case has its text");
        if case["launcher"] == Value::Bool(true) {
            assert_eq!(launcher_policy(), expected);
            continue;
        }
        let uri = text(case, "uri").expect("an original world has its address");
        let origin = world_origin(uri).expect("an original world's address is accepted");
        assert_eq!(content_security_policy(&origin), expected, "{uri}");
        worlds += 1;
    }
    assert_eq!(worlds, 3, "original worlds");
}

/// The document handed to the page is always private and always the desktop's.
#[test]
fn lpw_11_5_private_document_vectors() {
    check_all(include_str!("../vectors/private_document.json"), |case| {
        compare(
            text(case, "expect")?,
            private_document(text(case, "uri")?, text(case, "db")?).as_str(),
        )
    });
}

/// A pinned address becomes the private document with its fingerprint, or is refused with the
/// first failing reason.
#[test]
fn lpw_18_3_pinned_document_vectors() {
    check_all(include_str!("../vectors/pinned_document.json"), |case| {
        let expect = &case["expect"];
        let expected: Result<&str, &str> =
            match (expect["document"].as_str(), expect["refused"].as_str()) {
                (Some(document), None) => Ok(document),
                (None, Some(reason)) => Err(reason),
                _ => return Err(format!("malformed expect {expect}")),
            };
        let answer = pinned_document(
            text(case, "uri")?,
            text(case, "db")?,
            text(case, "fingerprint")?,
        );
        let got = answer.as_ref().map(|d| d.as_str()).map_err(|r| r.reason());
        compare(expected, got)
    });
}

/// The official address becomes the official document, or is refused with the first failing reason.
#[test]
fn acs_12_1_official_document_vectors() {
    check_all(include_str!("../vectors/official_document.json"), |case| {
        let expect = &case["expect"];
        let expected: Result<&str, &str> =
            match (expect["document"].as_str(), expect["refused"].as_str()) {
                (Some(document), None) => Ok(document),
                (None, Some(reason)) => Err(reason),
                _ => return Err(format!("malformed expect {expect}")),
            };
        let answer = official_document(text(case, "uri")?, text(case, "db")?);
        let got = answer.as_ref().map(|d| d.as_str()).map_err(|r| r.reason());
        compare(expected, got)
    });
}

/// Only the store page may be opened outside the shell.
#[test]
fn lpw_11_3_external_vectors() {
    check_all(include_str!("../vectors/external.json"), |case| {
        let expected = case["expect"].as_bool().ok_or("malformed expect")?;
        compare(expected, external_allowed(text(case, "url")?))
    });
}

/// A save is refused unless its name, type and size are all allowed, with the first failing reason.
#[test]
fn lpw_11_3_saved_file_vectors() {
    check_all(include_str!("../vectors/saved_file.json"), |case| {
        let byte_len = case["byte_len"].as_u64().ok_or("malformed byte_len")?;
        let got = saved_file_refusal(text(case, "file_name")?, text(case, "mime_type")?, byte_len)
            .map(|r| r.reason());
        compare(optional_text(case)?, got)
    });
}

/// The permissions policy turns every named device feature off and leaves pads, fullscreen and autoplay alone.
#[test]
fn lpw_11_2_permissions_policy_denies_device_features() {
    let policy = permissions_policy();
    let mut features = Vec::new();
    for entry in policy.split(", ") {
        let feature = entry
            .strip_suffix("=()")
            .unwrap_or_else(|| panic!("entry {entry:?} of {policy:?} is not <feature>=()"));
        assert!(
            !feature.is_empty() && feature.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'),
            "entry {entry:?} of {policy:?} has no plain feature name"
        );
        features.push(feature);
    }
    assert_eq!(
        features,
        vec![
            "accelerometer",
            "ambient-light-sensor",
            "bluetooth",
            "browsing-topics",
            "camera",
            "clipboard-read",
            "display-capture",
            "encrypted-media",
            "geolocation",
            "gyroscope",
            "hid",
            "idle-detection",
            "local-fonts",
            "magnetometer",
            "microphone",
            "midi",
            "payment",
            "publickey-credentials-get",
            "screen-wake-lock",
            "serial",
            "sync-xhr",
            "usb",
            "window-management",
            "xr-spatial-tracking",
        ],
        "the features {policy:?} denies"
    );
    for spared in ["gamepad", "fullscreen", "autoplay"] {
        assert!(
            !features.contains(&spared),
            "{spared} must stay allowed: {policy:?}"
        );
    }
}

/// A field that is JSON null or a string; anything else is a malformed case.
fn nullable_text<'a>(value: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match &value[key] {
        Value::Null => Ok(None),
        Value::String(s) => Ok(Some(s.as_str())),
        other => Err(format!("malformed {key} {other}")),
    }
}

/// The document script is the fixed wrapper around the escaped JSON string literal, byte for byte.
#[test]
fn lpw_45_1_document_script_vectors() {
    check_all(include_str!("../vectors/document_script.json"), |case| {
        compare(
            text(case, "expect")?,
            document_script(text(case, "json")?).as_str(),
        )
    });
}

/// The connection allowlist is the exact text that admits every address and every redirect.
#[test]
fn rb_181_1_connection_allowlist_is_the_exact_text() {
    assert_eq!(connection_allowlist(), r#"("*://*:*");redirects=allow"#);
}

/// A scheme answers only a GET on its own scheme and host with a listed file, and every answer
/// carries the policy headers in order, plus the connection allowlist when the site asks for it
/// and the file's type when it is served.
#[test]
fn lpw_45_1_answer_request_vectors() {
    check_all(include_str!("../vectors/answer_request.json"), |case| {
        let files = case["files"]
            .as_array()
            .ok_or("the case has no files")?
            .iter()
            .map(|f| f.as_str().ok_or("a file name is not text"))
            .collect::<Result<Vec<&str>, _>>()?;
        let allowlist = match &case["allowlist"] {
            Value::Null => false,
            Value::Bool(asked) => *asked,
            other => return Err(format!("malformed allowlist {other}")),
        };
        let site = Site {
            scheme: text(case, "scheme")?,
            host: text(case, "host")?,
            files: files.as_slice(),
            policy: nullable_text(case, "policy")?,
            allowlist,
        };
        let answer = answer_request(text(case, "method")?, text(case, "url")?, &site);
        let expect = &case["expect"];
        let status = expect["status"]
            .as_u64()
            .and_then(|s| u16::try_from(s).ok())
            .ok_or_else(|| format!("malformed status {}", expect["status"]))?;
        let csp = expect["csp"].as_str().ok_or("the case has no csp")?;
        compare(status, answer.status).map_err(|why| format!("status: {why}"))?;
        let served = match answer.file {
            None => None,
            Some(i) => Some(
                files
                    .get(i)
                    .copied()
                    .ok_or_else(|| format!("file index {i} is outside {files:?}"))?,
            ),
        };
        compare(nullable_text(expect, "file")?, served).map_err(|why| format!("file: {why}"))?;
        let mut headers: Vec<(&'static str, String)> = vec![
            ("Content-Security-Policy", csp.to_owned()),
            ("X-Content-Type-Options", "nosniff".to_owned()),
            ("Permissions-Policy", permissions_policy().to_owned()),
        ];
        if let Some(allowlist) = nullable_text(expect, "allowlist")? {
            headers.push(("Connection-Allowlist", allowlist.to_owned()));
        }
        if let Some(content_type) = nullable_text(expect, "content_type")? {
            headers.push(("Content-Type", content_type.to_owned()));
        }
        compare(headers, answer.headers.clone()).map_err(|why| format!("headers: {why}"))
    });
}

/// openExternal hands over only an allow-listed address, and none within a second of the last.
#[test]
fn lpw_45_1_external_open_vectors() {
    check_all(include_str!("../vectors/external_open.json"), |case| {
        let since_last_ms = match &case["since_last_ms"] {
            Value::Null => None,
            other => Some(
                other
                    .as_u64()
                    .ok_or_else(|| format!("malformed since_last_ms {other}"))?,
            ),
        };
        let expected = case["expect"].as_bool().ok_or("malformed expect")?;
        compare(
            expected,
            external_open_allowed(text(case, "url")?, since_last_ms),
        )
    });
}

/// The gap between two handed-over addresses is the Electron shell's one second.
#[test]
fn lpw_45_1_open_external_gap_is_one_second() {
    assert_eq!(OPEN_EXTERNAL_GAP_MS, 1000);
}

/// A bundle file stops the shell when its name is outside the served charset, then when it has no type.
#[test]
fn lpw_45_1_bundle_file_vectors() {
    check_all(include_str!("../vectors/bundle_file.json"), |case| {
        compare(
            optional_text(case)?,
            bundle_file_refusal(text(case, "file")?).map(|r| r.reason()),
        )
    });
}

fn flag(case: &Value, key: &str) -> Result<bool, String> {
    case[key]
        .as_bool()
        .ok_or_else(|| format!("the case has no boolean field {key}"))
}

/// A relayed Shift+Tab reaches Steam only with Steam there, the overlay closed and no request in the last second.
#[test]
fn lpw_45_1_overlay_open_vectors() {
    check_all(include_str!("../vectors/overlay_open.json"), |case| {
        let since_last_ms = match &case["since_last_ms"] {
            Value::Null => None,
            other => Some(
                other
                    .as_u64()
                    .ok_or_else(|| format!("malformed since_last_ms {other}"))?,
            ),
        };
        let expected = case["expect"].as_bool().ok_or("malformed expect")?;
        compare(
            expected,
            overlay_open_allowed(
                flag(case, "steam")?,
                flag(case, "overlay_open")?,
                since_last_ms,
            ),
        )
    });
}

/// The app id is the trimmed text when it is 1 to 10 ASCII digits worth 1 to u32::MAX, else none.
#[test]
fn lpw_45_1_steam_app_id_vectors() {
    check_all(include_str!("../vectors/steam_app_id.json"), |case| {
        let expected = match &case["expect"] {
            Value::Null => None,
            other => Some(
                other
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .ok_or_else(|| format!("malformed expect {other}"))?,
            ),
        };
        compare(expected, steam_app_id(text(case, "text")?))
    });
}

/// The gap between two overlay requests passed on to Steam is one second.
#[test]
fn lpw_45_1_open_overlay_gap_is_one_second() {
    assert_eq!(OPEN_OVERLAY_GAP_MS, 1000);
}
