//! The Tauri app's own decisions that are not rules: which address is a window's own page, what
//! a world's window is opened with, and where the app keeps its data. Every rule (which request
//! a scheme answers, the policy, the document, the bridge's checks) is `shell_core`'s; this crate
//! calls it and adds none. Pure functions; `main.rs` is the wiring around them.

use std::{ffi::OsString, path::PathBuf};

use shell_core::{content_security_policy, document_script, private_document, world_origin};
use tauri::Url;

mod commands;
pub use commands::COMMANDS;

/// The one host each of the app's schemes serves.
pub const APP_HOST: &str = "localhost";
/// The label of the window that holds the game page.
pub const GAME_LABEL: &str = "game";
/// The label of the window that holds the launcher page.
pub const LAUNCHER_LABEL: &str = "launcher";

/// The address a window on `scheme` loads.
pub fn page_url(scheme: &str) -> String {
    format!("{scheme}://{APP_HOST}/")
}

/// Whether `url` is the app's page on `scheme`: at the app's host with no userinfo and no port
/// of its own. The parts are compared, never an origin string, which is `null` for every scheme
/// but the web's. `webview2` selects the form WebView2 serves a custom scheme in,
/// `http://<scheme>.localhost`.
pub fn is_own_url(url: &str, scheme: &str, webview2: bool) -> bool {
    let Ok(url) = Url::parse(url) else {
        return false;
    };
    let at_home = if webview2 {
        url.scheme() == "http" && url.host_str() == Some(format!("{scheme}.{APP_HOST}").as_str())
    } else {
        url.scheme() == scheme && url.host_str() == Some(APP_HOST)
    };
    at_home && url.port().is_none() && url.username().is_empty() && url.password().is_none()
}

/// What a world's game window is opened with: the policy its page is served under and the
/// script that defines its shell document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct World {
    pub policy: String,
    pub script: String,
}

/// The world at `uri` and `db`, or the reason `shell_core::world_origin` refuses the address.
/// This process cannot run the client's resolver, so an address the resolver refuses and
/// `world_origin` accepts opens a window whose client refuses the document at boot.
pub fn world_for(uri: &str, db: &str) -> Result<World, &'static str> {
    let origin = world_origin(uri).map_err(|refusal| refusal.reason())?;
    Ok(World {
        policy: content_security_policy(&origin),
        script: document_script(&private_document(uri, db)),
    })
}

/// The directory the last `--user-data-dir=<path>` argument names, when its path is not empty.
/// An argument that is not UTF-8 is not read.
pub fn user_data_dir<I: IntoIterator<Item = OsString>>(args: I) -> Option<PathBuf> {
    args.into_iter()
        .filter_map(|arg| {
            let path = arg.to_str()?.strip_prefix("--user-data-dir=")?;
            (!path.is_empty()).then(|| PathBuf::from(path))
        })
        .last()
}
