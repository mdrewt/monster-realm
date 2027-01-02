//! `shell-core` exported for Node (`wasm-pack build --target nodejs`), for Electron's main
//! process. Marshaling only: every rule is `shell-core`'s. The one thing made here is the hash of
//! a world's password, which Electron's own crypto cannot compute.
#![forbid(unsafe_code)]

use argon2::{Algorithm, Argon2, Params, Version};
use wasm_bindgen::prelude::*;

/// Argon2id's memory in KiB, passes and lanes: the OWASP minimum of 19 MiB, two passes, one lane.
const HASH_MEMORY_KIB: u32 = 19_456;
const HASH_PASSES: u32 = 2;
const HASH_LANES: u32 = 1;
const HASH_BYTES: usize = 32;
const PASSWORD_MAX_BYTES: usize = 1024;
const SALT_MIN_BYTES: usize = 16;
const SALT_MAX_BYTES: usize = 64;

/// The Argon2id (version 1.3) hash of `password` under `salt`: 32 bytes. Refuses an empty
/// password, one over 1024 bytes, and a salt under 16 or over 64 bytes.
pub fn argon2id(password: &[u8], salt: &[u8]) -> Result<[u8; HASH_BYTES], &'static str> {
    if password.is_empty() {
        return Err("the password is empty");
    }
    if password.len() > PASSWORD_MAX_BYTES {
        return Err("the password is too long");
    }
    if salt.len() < SALT_MIN_BYTES || salt.len() > SALT_MAX_BYTES {
        return Err("the salt must be 16 to 64 bytes");
    }
    let params = Params::new(HASH_MEMORY_KIB, HASH_PASSES, HASH_LANES, Some(HASH_BYTES))
        .map_err(|_| "the hash's parameters are refused")?;
    let mut hash = [0u8; HASH_BYTES];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password, salt, &mut hash)
        .map_err(|_| "the password could not be hashed")?;
    Ok(hash)
}

/// [`argon2id`] of a password's UTF-8 bytes; throws an `Error` whose message is the reason.
#[wasm_bindgen]
pub fn password_hash(password: &str, salt: &[u8]) -> Result<Vec<u8>, JsError> {
    argon2id(password.as_bytes(), salt)
        .map(|hash| hash.to_vec())
        .map_err(JsError::new)
}

fn refused(refusal: shell_core::Refusal) -> JsError {
    JsError::new(refusal.reason())
}

#[wasm_bindgen]
pub fn served_file(path: &str, files: Vec<String>) -> Option<u32> {
    let files: Vec<&str> = files.iter().map(String::as_str).collect();
    shell_core::served_file(path, &files).and_then(|index| u32::try_from(index).ok())
}

#[wasm_bindgen]
pub fn content_type(name: &str) -> Option<String> {
    shell_core::content_type(name).map(str::to_owned)
}

/// The origin's text; throws an `Error` whose message is the refusal's reason.
#[wasm_bindgen]
pub fn world_origin(uri: &str) -> Result<String, JsError> {
    shell_core::world_origin(uri)
        .map(|origin| origin.as_str().to_owned())
        .map_err(refused)
}

/// The game page's policy for the world at `uri`, naming the telemetry endpoint `telemetry` when
/// one is given (`undefined` from JavaScript is none); throws as `world_origin` does, and as
/// `telemetry_origin` does for an endpoint it refuses. It takes text because a `WorldOrigin` and
/// a `TelemetryOrigin` cannot cross to JavaScript.
#[wasm_bindgen]
pub fn content_security_policy(uri: &str, telemetry: Option<String>) -> Result<String, JsError> {
    let origin = shell_core::world_origin(uri).map_err(refused)?;
    match telemetry {
        None => Ok(shell_core::content_security_policy(&origin)),
        Some(endpoint) => shell_core::telemetry_origin(&endpoint)
            .map(|telemetry| {
                shell_core::content_security_policy_with_telemetry(&origin, &telemetry)
            })
            .map_err(refused),
    }
}

/// The origin of the account service a build's page signs a browser in at; throws an `Error`
/// whose message is the refusal's reason.
#[wasm_bindgen]
pub fn account_service_origin(issuer: &str) -> Result<String, JsError> {
    shell_core::account_service_origin(issuer)
        .map(|origin| origin.as_str().to_owned())
        .map_err(refused)
}

/// The policy of a page the gate serves to a browser for the world at `uri`, which signs in at
/// `account_service`; throws as `world_origin` and `account_service_origin` do.
#[wasm_bindgen]
pub fn browser_page_policy(uri: &str, account_service: &str) -> Result<String, JsError> {
    let origin = shell_core::world_origin(uri).map_err(refused)?;
    shell_core::account_service_origin(account_service)
        .map(|service| shell_core::content_security_policy_with_account_service(&origin, &service))
        .map_err(refused)
}

/// The `Referrer-Policy` of a page that signs in at `account_service`; throws as
/// `account_service_origin` does.
#[wasm_bindgen]
pub fn referrer_policy(account_service: &str) -> Result<String, JsError> {
    shell_core::account_service_origin(account_service)
        .map(|service| shell_core::referrer_policy(&service).to_owned())
        .map_err(refused)
}

/// The telemetry endpoint's origin; throws an `Error` whose message is the refusal's reason.
#[wasm_bindgen]
pub fn telemetry_origin(endpoint: &str) -> Result<String, JsError> {
    shell_core::telemetry_origin(endpoint)
        .map(|origin| origin.as_str().to_owned())
        .map_err(refused)
}

#[wasm_bindgen]
pub fn launcher_policy() -> String {
    shell_core::launcher_policy().to_owned()
}

#[wasm_bindgen]
pub fn permissions_policy() -> String {
    shell_core::permissions_policy().to_owned()
}

#[wasm_bindgen]
pub fn private_document(uri: &str, db: &str) -> String {
    shell_core::private_document(uri, db)
}

/// The document's JSON; throws an `Error` whose message is the refusal's reason.
#[wasm_bindgen]
pub fn pinned_document(uri: &str, db: &str, fingerprint: &str) -> Result<String, JsError> {
    shell_core::pinned_document(uri, db, fingerprint).map_err(refused)
}

/// The official server's document as JSON; throws an `Error` whose message is the refusal's
/// reason.
#[wasm_bindgen]
pub fn official_document(uri: &str, db: &str) -> Result<String, JsError> {
    shell_core::official_document(uri, db).map_err(refused)
}

/// What a scheme answers a request with: the status, the index in the file list of the file to
/// send, and the headers in order as name, value, name, value.
#[wasm_bindgen]
pub struct Answer {
    #[wasm_bindgen(readonly)]
    pub status: u16,
    #[wasm_bindgen(readonly)]
    pub file: Option<u32>,
    #[wasm_bindgen(readonly, getter_with_clone)]
    pub headers: Vec<String>,
}

/// `shell_core::answer_request` for the site these arguments describe: its scheme, its host, the
/// names it may serve, its policy (`undefined` from JavaScript is none) and whether its responses
/// carry the connection allowlist.
#[wasm_bindgen]
pub fn answer_request(
    method: &str,
    url: &str,
    scheme: &str,
    host: &str,
    files: Vec<String>,
    policy: Option<String>,
    allowlist: bool,
) -> Answer {
    let files: Vec<&str> = files.iter().map(String::as_str).collect();
    let site = shell_core::Site {
        scheme,
        host,
        files: &files,
        policy: policy.as_deref(),
        allowlist,
    };
    let answer = shell_core::answer_request(method, url, &site);
    Answer {
        status: answer.status,
        file: answer.file.and_then(|index| u32::try_from(index).ok()),
        headers: answer
            .headers
            .into_iter()
            .flat_map(|(name, value)| [name.to_owned(), value])
            .collect(),
    }
}

/// `since_last_ms` is a JavaScript number (`undefined`: no address was handed over yet). It is
/// converted as `as` converts: a fraction is dropped, and a time that is not a number or that ran
/// backwards counts as none passed, so the address is refused.
#[wasm_bindgen]
pub fn external_open_allowed(url: &str, since_last_ms: Option<f64>) -> bool {
    shell_core::external_open_allowed(url, since_last_ms.map(|since| since as u64))
}

/// The refusal's reason, or `undefined`.
#[wasm_bindgen]
pub fn bundle_file_refusal(name: &str) -> Option<String> {
    shell_core::bundle_file_refusal(name).map(|refusal| refusal.reason().to_owned())
}

/// The refusal's reason, or `undefined`. `byte_len` is a `u64` (a BigInt in JavaScript), so no
/// length wraps on the way in.
#[wasm_bindgen]
pub fn saved_file_refusal(name: &str, mime_type: &str, byte_len: u64) -> Option<String> {
    shell_core::saved_file_refusal(name, mime_type, byte_len).map(|r| r.reason().to_owned())
}

#[wasm_bindgen]
pub fn game_scheme() -> String {
    shell_core::GAME_SCHEME.to_owned()
}

#[wasm_bindgen]
pub fn launcher_scheme() -> String {
    shell_core::LAUNCHER_SCHEME.to_owned()
}

#[cfg(test)]
mod lib_tests;
