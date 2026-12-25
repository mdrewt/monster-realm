//! The Tauri app's own decisions that are not rules: which address is a window's own page, what
//! a world's window is opened with, and where the app keeps its data. Every rule (which request
//! a scheme answers, the policy, the document, the bridge's checks) is `shell_core`'s; this crate
//! calls it and adds none. Beside its pure functions it holds the two pieces of state the rules
//! are asked about (`Gap`, `OverlayGate`); `main.rs` is the wiring around them.

use std::{
    ffi::OsString,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

use serde::Deserialize;
use shell_core::{
    content_security_policy, document_script, overlay_open_allowed, private_document, world_origin,
    OPEN_OVERLAY_GAP_MS,
};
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

/// Why this app opens no address that carries a certificate fingerprint.
const PIN_NOT_ENFORCED: &str =
    "this app cannot check a server's certificate fingerprint; join this server with the app that can";

/// The world at `uri` and `db`, or the reason `shell_core::world_origin` refuses the address.
/// This process cannot run the client's resolver, so an address the resolver refuses and
/// `world_origin` accepts opens a window whose client refuses the document at boot.
///
/// `pinned` says the address came with a certificate fingerprint. The system webview gives this
/// app no say over which certificate a connection takes, so it cannot hold a server to one: a
/// pinned address is refused whatever it is, never opened with the fingerprint left out.
pub fn world_for(uri: &str, db: &str, pinned: bool) -> Result<World, &'static str> {
    if pinned {
        return Err(PIN_NOT_ENFORCED);
    }
    let origin = world_origin(uri).map_err(|refusal| refusal.reason())?;
    Ok(World {
        policy: content_security_policy(&origin),
        script: document_script(&private_document(uri, db)),
    })
}

/// A typed address as the launcher sends it: these two strings, and whether it came with a
/// certificate fingerprint. Any other member is refused.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub uri: String,
    pub db: String,
    /// Whether the entry has a `fingerprint` member, whatever its value: `null` and a malformed
    /// one count, so no spelling of a pinned address is opened as an unpinned one.
    #[serde(default, rename = "fingerprint", deserialize_with = "member_present")]
    pub pinned: bool,
}

/// `true` for a member that is there, read past whatever it holds.
fn member_present<'de, D: serde::Deserializer<'de>>(value: D) -> Result<bool, D::Error> {
    serde::de::IgnoredAny::deserialize(value).map(|_| true)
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

/// A time gap kept without a clock: a thread that sleeps the gap ends it, so the gap is never
/// shorter than asked and may be a little longer.
#[derive(Debug, Default)]
pub struct Gap(Arc<AtomicBool>);

impl Gap {
    /// The time since the gap started, as a rule is asked it: zero while it runs, `None` after.
    pub fn since_ms(&self) -> Option<u64> {
        self.0.load(Ordering::SeqCst).then_some(0)
    }

    /// Start a gap of `ms` milliseconds. `false`, and nothing changes, while one is running or
    /// when the thread that would end it cannot be started.
    pub fn start(&self, ms: u64) -> bool {
        if self.0.swap(true, Ordering::SeqCst) {
            return false;
        }
        let running = Arc::clone(&self.0);
        let sleeper = thread::Builder::new().spawn(move || {
            thread::sleep(Duration::from_millis(ms));
            running.store(false, Ordering::SeqCst);
        });
        if sleeper.is_err() {
            self.0.store(false, Ordering::SeqCst);
        }
        sleeper.is_ok()
    }
}

/// When a relayed Shift+Tab is passed on to Steam. It holds no Steam handle, so every system
/// builds it; where the app has no Steam binding it is made with `steam` false.
#[derive(Debug)]
pub struct OverlayGate {
    steam: bool,
    open: AtomicBool,
    asked: Gap,
}

impl OverlayGate {
    /// `steam`: whether the app initialised Steam.
    pub fn new(steam: bool) -> Self {
        Self {
            steam,
            open: AtomicBool::new(false),
            asked: Gap::default(),
        }
    }

    /// Steam reported its overlay opened (`true`) or closed (`false`).
    pub fn set_open(&self, open: bool) {
        self.open.store(open, Ordering::SeqCst);
    }

    /// What Steam last reported: whether its overlay is open.
    pub fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }

    /// Whether a request is passed on to Steam now, by `overlay_open_allowed`. An answer of
    /// `true` starts the gap; a refused request neither starts nor lengthens one.
    pub fn ask(&self) -> bool {
        overlay_open_allowed(self.steam, self.is_open(), self.asked.since_ms())
            && self.asked.start(OPEN_OVERLAY_GAP_MS)
    }
}
