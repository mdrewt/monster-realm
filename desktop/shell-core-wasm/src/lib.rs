//! `shell-core` exported for Node (`wasm-pack build --target nodejs`), for Electron's main
//! process. Marshaling only: every rule is `shell-core`'s.
#![forbid(unsafe_code)]

use wasm_bindgen::prelude::*;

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

/// The game page's policy for the world at `uri`; throws as `world_origin` does. It takes the
/// address because a `WorldOrigin` cannot cross to JavaScript.
#[wasm_bindgen]
pub fn content_security_policy(uri: &str) -> Result<String, JsError> {
    shell_core::world_origin(uri)
        .map(|origin| shell_core::content_security_policy(&origin))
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

#[wasm_bindgen]
pub fn external_allowed(url: &str) -> bool {
    shell_core::external_allowed(url)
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
