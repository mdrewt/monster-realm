//! The world password's hash against answers another Argon2id implementation gave (Node's
//! `crypto.argon2Sync`: 19456 KiB, 2 passes, 1 lane, a 32-byte tag), and the inputs it refuses.
//! Then the exports that convert what crosses to JavaScript (the policies, the official document,
//! a scheme's answer, the time since the last opened address, a bundle name's refusal) against
//! `shell-core`'s own answers. A `JsError` cannot be made outside wasm, so the refusals of the
//! exports that throw are tested through the wasm build (desktop/electron/src/core.test.ts).

use crate::{
    account_service_origin, answer_request, argon2id, browser_page_policy, bundle_file_refusal,
    content_security_policy, external_open_allowed, official_document, referrer_policy,
    telemetry_origin, Answer,
};

const PASSWORD: &[u8] = b"correct horse battery staple";

/// The salt bytes 0, 1, 2, …
fn counting_salt() -> [u8; 16] {
    let mut salt = [0; 16];
    for (byte, value) in salt.iter_mut().zip(0..) {
        *byte = value;
    }
    salt
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn lpw_14_6_argon2id_gives_the_known_answer() {
    assert_eq!(
        argon2id(PASSWORD, &counting_salt()).map(|tag| hex(&tag)),
        Ok("818259b6310026a8e0dbac5d2e6927abcfdb07b32258fac4f61b18b80f929085".to_owned())
    );
}

#[test]
fn lpw_14_6_argon2id_hashes_the_utf8_bytes_with_a_long_salt() {
    let spoken = "p\u{e4}ssw\u{f6}rd-\u{fc}n\u{ef}code";
    assert_eq!(
        argon2id(spoken.as_bytes(), &[0xa5; 32]).map(|tag| hex(&tag)),
        Ok("c5cfb1a10200c732c4488eefd576faa57800b3a2944dedf3cdd978044eac210f".to_owned())
    );
}

#[test]
fn lpw_14_6_argon2id_refuses_an_empty_or_too_long_password() {
    let salt = counting_salt();
    assert!(argon2id(b"", &salt).is_err());
    assert!(argon2id(&[b'a'; 1025], &salt).is_err());
    assert!(argon2id(&[b'a'; 1024], &salt).is_ok());
}

#[test]
fn lpw_14_6_argon2id_refuses_a_salt_outside_16_to_64_bytes() {
    assert!(argon2id(PASSWORD, &[7; 15]).is_err());
    assert!(argon2id(PASSWORD, &[7; 65]).is_err());
    assert!(argon2id(PASSWORD, &[7; 64]).is_ok());
}

const WORLD: &str = "WSS://Play.Example:3000/x/";
const ENDPOINT: &str = "HTTPS://Otlp.Example:4318/";

fn world() -> shell_core::WorldOrigin {
    shell_core::world_origin(WORLD).expect("the world's address is accepted")
}

fn endpoint() -> shell_core::TelemetryOrigin {
    shell_core::telemetry_origin(ENDPOINT).expect("the endpoint is accepted")
}

#[test]
fn lpw_16_4_policy_without_an_endpoint_is_the_cores() {
    assert_eq!(
        content_security_policy(WORLD, None).ok(),
        Some(shell_core::content_security_policy(&world()))
    );
}

#[test]
fn lpw_16_4_policy_with_an_endpoint_is_the_cores_with_telemetry() {
    assert_eq!(
        content_security_policy(WORLD, Some(ENDPOINT.to_owned())).ok(),
        Some(shell_core::content_security_policy_with_telemetry(
            &world(),
            &endpoint()
        ))
    );
}

#[test]
fn acs_12_1_official_document_is_the_cores_answer() {
    let written = shell_core::official_document(WORLD, "realm").expect("the address is accepted");
    assert_eq!(official_document(WORLD, "realm").ok(), Some(written));
}

#[test]
fn lpw_16_4_telemetry_origin_is_the_cores_answer() {
    assert_eq!(
        telemetry_origin(ENDPOINT).ok().as_deref(),
        Some(endpoint().as_str())
    );
}

/// An account service under each of the two schemes.
const SERVICES: [&str; 2] = ["HTTPS://Auth.Example:8443/", "http://LocalHost:4455"];

fn service(issuer: &str) -> shell_core::AccountServiceOrigin {
    shell_core::account_service_origin(issuer).expect("the service is accepted")
}

#[test]
fn acs_17_6_account_service_origin_is_the_cores_answer() {
    for issuer in SERVICES {
        assert_eq!(
            account_service_origin(issuer).ok().as_deref(),
            Some(service(issuer).as_str())
        );
    }
}

#[test]
fn acs_17_6_browser_page_policy_is_the_cores_with_the_service() {
    for issuer in SERVICES {
        assert_eq!(
            browser_page_policy(WORLD, issuer).ok(),
            Some(shell_core::content_security_policy_with_account_service(
                &world(),
                &service(issuer)
            ))
        );
    }
}

#[test]
fn acs_17_6_referrer_policy_is_the_cores_answer() {
    for issuer in SERVICES {
        assert_eq!(
            referrer_policy(issuer).ok().as_deref(),
            Some(shell_core::referrer_policy(&service(issuer)))
        );
    }
}

const SITE_FILES: [&str; 2] = ["index.html", "assets/a.js"];

/// The export's answer to a GET of `url` at the game scheme's host `app`, once it is known to be
/// the core's: the same status, file index and headers, flattened in order.
fn cores_answer(url: &str, policy: Option<&str>, allowlist: bool) -> Answer {
    let core = shell_core::answer_request(
        "GET",
        url,
        &shell_core::Site {
            scheme: "mr",
            host: "app",
            files: &SITE_FILES,
            policy,
            allowlist,
        },
    );
    let got = answer_request(
        "GET",
        url,
        "mr",
        "app",
        SITE_FILES.map(str::to_owned).to_vec(),
        policy.map(str::to_owned),
        allowlist,
    );
    let file = core
        .file
        .map(|index| u32::try_from(index).expect("a small index"));
    let headers: Vec<String> = core
        .headers
        .into_iter()
        .flat_map(|(name, value)| [name.to_owned(), value])
        .collect();
    assert_eq!(got.status, core.status, "{url}");
    assert_eq!(got.file, file, "{url}");
    assert_eq!(got.headers, headers, "{url}");
    got
}

/// Whether the flat list has the allowlist header's name where a name goes.
fn has_allowlist(answer: &Answer) -> bool {
    answer
        .headers
        .chunks(2)
        .any(|pair| pair[0] == "Connection-Allowlist")
}

#[test]
fn rb_181_2_answer_request_serves_as_the_core_does() {
    for allowlist in [false, true] {
        let answer = cores_answer("mr://app/assets/a.js", Some("game-policy"), allowlist);
        assert_eq!((answer.status, answer.file), (200, Some(1)));
        assert_eq!(has_allowlist(&answer), allowlist);
    }
}

#[test]
fn rb_181_2_answer_request_refuses_as_the_core_does() {
    for allowlist in [false, true] {
        let answer = cores_answer("mr://app/missing.js", Some("game-policy"), allowlist);
        assert_eq!((answer.status, answer.file), (404, None));
        assert_eq!(has_allowlist(&answer), allowlist);
    }
}

#[test]
fn rb_181_2_answer_request_without_a_policy_answers_as_the_core_does() {
    for allowlist in [false, true] {
        let answer = cores_answer("mr://app/index.html", None, allowlist);
        assert_eq!((answer.status, answer.file), (404, None));
        assert_eq!(has_allowlist(&answer), allowlist);
    }
}

#[test]
fn rb_181_2_external_open_saturates_the_time_since_the_last() {
    for (since_last_ms, allowed) in [
        (None, true),
        (Some(0.0), false),
        (Some(999.0), false),
        (Some(999.9), false),
        (Some(1000.0), true),
        (Some(-1.0), false),
        (Some(-5000.0), false),
        (Some(f64::NAN), false),
        (Some(f64::INFINITY), true),
        (Some(f64::NEG_INFINITY), false),
    ] {
        assert_eq!(
            external_open_allowed("https://store.steampowered.com/", since_last_ms),
            allowed,
            "{since_last_ms:?}"
        );
        assert!(
            !external_open_allowed("https://evil.example/", since_last_ms),
            "off the list, {since_last_ms:?}"
        );
    }
}

#[test]
fn rb_181_2_bundle_file_refusal_gives_the_cores_reason() {
    for (name, refused) in [
        ("assets/a-1.js", false),
        ("shell-config.js", false),
        ("a b.js", true),
        ("notes.map", true),
    ] {
        let reason = shell_core::bundle_file_refusal(name).map(|r| r.reason().to_owned());
        assert_eq!(reason.is_some(), refused, "{name}");
        assert_eq!(bundle_file_refusal(name), reason, "{name}");
    }
}
