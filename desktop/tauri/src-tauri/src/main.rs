//! The Tauri app's process: the two windows, the two scheme handlers, the bridge's commands and
//! the hand-over between launcher and game. It decides nothing about an address, a path, a link
//! or a save: those are `shell_core`'s rules.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    borrow::Cow,
    fs::{self, File, OpenOptions, TryLockError},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, MutexGuard, PoisonError,
    },
};

use monster_realm_desktop::{
    is_own_url, page_url, user_data_dir, world_for, Gap, OverlayGate, World, GAME_LABEL,
    LAUNCHER_LABEL,
};
use serde::{Deserialize, Serialize};
use shell_core::{
    answer_request, external_open_allowed, launcher_policy, saved_file_refusal, Site, GAME_SCHEME,
    LAUNCHER_SCHEME, OPEN_EXTERNAL_GAP_MS,
};
use tauri::{
    http,
    webview::{NewWindowResponse, PageLoadEvent, PermissionResponse},
    AppHandle, Manager, RunEvent, State, Webview, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

#[cfg(windows)]
mod overlay;

// GAME_NAMES, GAME_BYTES, LAUNCHER_NAMES, LAUNCHER_BYTES: the two bundles, embedded by build.rs.
include!(concat!(env!("OUT_DIR"), "/bundles.rs"));

/// Steam's overlay over the game window. The app links a Steam binding on Windows only; on
/// every other system Steam counts as absent and the game window has no surface.
struct Overlay {
    gate: Arc<OverlayGate>,
    #[cfg(windows)]
    steam: Option<overlay::Steam>,
}

impl Overlay {
    /// Initialise Steam under the app id of `steam_appid.txt`, read when the app is built. The
    /// app runs without Steam when its client is not running. Called before any thread starts.
    fn start() -> Self {
        #[cfg(windows)]
        {
            let client = shell_core::steam_app_id(include_str!("../steam_appid.txt"))
                .and_then(overlay::connect);
            let gate = Arc::new(OverlayGate::new(client.is_some()));
            let steam = client.map(|client| overlay::Steam::new(client, Arc::clone(&gate)));
            Self { gate, steam }
        }
        #[cfg(not(windows))]
        Self {
            gate: Arc::new(OverlayGate::new(false)),
        }
    }

    /// The script that reports Shift+Tab, for a game window of an app that initialised Steam.
    fn relay(&self) -> Option<&'static str> {
        #[cfg(windows)]
        if self.steam.is_some() {
            return Some(include_str!("../scripts/overlay.js"));
        }
        None
    }

    /// Pass a relayed Shift+Tab on to Steam when the gate lets it; `false`: ignored. On top of
    /// the gate's rule the app passes nothing on while the overlay has nowhere to draw or the
    /// game window is not the one in front, and such a request starts no gap. A request that is
    /// ignored has the surface decide again who holds the keyboard.
    fn open(&self) -> bool {
        #[cfg(windows)]
        let ready = self.steam.as_ref().is_some_and(overlay::Steam::ready);
        #[cfg(not(windows))]
        let ready = true;
        let passed = ready && self.gate.ask();
        #[cfg(windows)]
        match &self.steam {
            Some(steam) if passed => steam.open(),
            Some(steam) => steam.attend(),
            None => {}
        }
        passed
    }

    /// Put the overlay's surface over the game window that was just built.
    fn cover(&self, app: &AppHandle, game: &WebviewWindow) {
        #[cfg(windows)]
        if let (Some(_), Ok(window)) = (&self.steam, game.hwnd()) {
            let owner = window.0 as isize;
            let handle = app.clone();
            // The surface is a window of the thread that owns the game window.
            let _ = app.run_on_main_thread(move || {
                if let Some(steam) = &handle.state::<Shell>().overlay.steam {
                    steam.cover(owner);
                }
            });
        }
        #[cfg(not(windows))]
        let _ = (app, game);
    }

    /// The game window moved or changed size.
    fn follow(&self) {
        #[cfg(windows)]
        if let Some(steam) = &self.steam {
            steam.follow();
        }
    }

    /// The game window closed.
    fn uncover(&self) {
        #[cfg(windows)]
        if let Some(steam) = &self.steam {
            steam.uncover();
        }
    }
}

/// What the process keeps between calls.
struct Shell {
    /// Where both windows' webviews keep their storage.
    data_dir: PathBuf,
    /// The open world's policy, fixed for its window's life; `None` while no world is open.
    policy: Mutex<Option<String>>,
    /// Runs while the bridge handed an address to the system browser within the last
    /// `OPEN_EXTERNAL_GAP_MS`.
    opened_external: Gap,
    /// Steam and its overlay.
    overlay: Overlay,
    /// A save dialog is open.
    saving: AtomicBool,
    /// The game window closed and the launcher is being opened in its place.
    handing_over: AtomicBool,
    /// The app was told to exit.
    quitting: AtomicBool,
    /// Held for the process's life: one instance per data directory.
    _instance: File,
}

/// The value behind `mutex`, also after a thread panicked while holding it.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Whether `url` is the page of `scheme` under this system's webview.
fn own(url: &str, scheme: &str) -> bool {
    is_own_url(url, scheme, cfg!(windows))
}

/// Whether a command came from the window labelled `label` while it shows its own page.
fn from_window(webview: &Webview, label: &str, scheme: &str) -> bool {
    webview.label() == label && webview.url().is_ok_and(|url| own(url.as_str(), scheme))
}

/// The body of an answer that serves no file.
const NOT_FOUND: &[u8] = b"not found";

/// The response to `request` on `scheme`: `answer_request`'s status and headers, and the bytes
/// of the file it names.
fn respond(
    request: &http::Request<Vec<u8>>,
    scheme: &str,
    names: &'static [&'static str],
    bytes: &'static [&'static [u8]],
    policy: Option<&str>,
) -> http::Response<Cow<'static, [u8]>> {
    let site = Site {
        scheme,
        host: monster_realm_desktop::APP_HOST,
        files: names,
        policy,
    };
    let answer = answer_request(request.method().as_str(), &request.uri().to_string(), &site);
    let body = answer.file.and_then(|index| bytes.get(index).copied());
    let mut response =
        http::Response::builder().status(if body.is_some() { answer.status } else { 404 });
    for (name, value) in &answer.headers {
        response = response.header(*name, value.as_str());
    }
    response
        .body(Cow::Borrowed(body.unwrap_or(NOT_FOUND)))
        .unwrap_or_else(|_| {
            // A header the builder refuses: nothing is served, and never as a success.
            let mut refused = http::Response::new(Cow::Borrowed(NOT_FOUND));
            *refused.status_mut() = http::StatusCode::NOT_FOUND;
            refused
        })
}

/// What the system's own webview needs beyond Tauri's builder.
fn harden_platform(window: &WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::WidgetExt;
        use webkit2gtk::{PermissionRequestExt, SettingsExt, WebViewExt};
        let on_close = window.clone();
        let on_crash = window.clone();
        // A failure leaves Tauri's own refusals in place.
        let _ = window.with_webview(move |webview| {
            let view = webview.inner();
            if let Some(settings) = WebViewExt::settings(&view) {
                // Neither is used by the client, and a peer connection is not bound by
                // `connect-src`.
                settings.set_enable_webrtc(false);
                settings.set_enable_media_stream(false);
            }
            // wry leaves a camera or microphone request to WebKitGTK's default.
            view.connect_permission_request(|_, request| {
                request.deny();
                true
            });
            // A page whose process died cannot be played or closed from inside.
            view.connect_web_process_terminated(move |_, _| {
                let _ = on_crash.close();
            });
            // A page's `window.close()` destroys the view and leaves the window.
            view.connect_destroy(move |_| {
                let _ = on_close.close();
            });
        });
    }
    #[cfg(not(target_os = "linux"))]
    let _ = window;
}

/// A window on `scheme` that refuses every foreign navigation, new window, download and
/// permission request.
fn window<'a>(
    app: &'a AppHandle,
    label: &str,
    scheme: &'static str,
) -> tauri::Result<WebviewWindowBuilder<'a, tauri::Wry, AppHandle>> {
    let url = page_url(scheme)
        .parse()
        .map_err(|_| tauri::Error::InvalidWebviewUrl("the app's own address"))?;
    Ok(
        WebviewWindowBuilder::new(app, label, WebviewUrl::CustomProtocol(url))
            .title("Monster Realm")
            .inner_size(1280.0, 720.0)
            .data_directory(app.state::<Shell>().data_dir.clone())
            .on_navigation(move |url| own(url.as_str(), scheme))
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_download(|_, _| false)
            .on_permission_request(|_, _| PermissionResponse::Deny)
            .devtools(false)
            .zoom_hotkeys_enabled(false),
    )
}

/// Show the launcher: the one already open, or a new one.
fn open_launcher(app: &AppHandle) -> tauri::Result<()> {
    if let Some(open) = app.get_webview_window(LAUNCHER_LABEL) {
        return open.set_focus();
    }
    let launcher = window(app, LAUNCHER_LABEL, LAUNCHER_SCHEME)?
        .initialization_script(include_str!("../scripts/launcher.js"))
        .build()?;
    harden_platform(&launcher);
    Ok(())
}

/// Open the game window on `world`'s document.
fn open_game(app: &AppHandle, world: &World) -> tauri::Result<()> {
    let closer = app.clone();
    let overlay = &app.state::<Shell>().overlay;
    let mut script = format!("{}\n{}", world.script, include_str!("../scripts/game.js"));
    if let Some(relay) = overlay.relay() {
        script.push('\n');
        script.push_str(relay);
    }
    let game = window(app, GAME_LABEL, GAME_SCHEME)?
        .initialization_script(script)
        // Play needs no launcher: it goes once the game page has loaded, after the launcher
        // page has kept the address it opened.
        .on_page_load(move |_, payload| {
            if payload.event() == PageLoadEvent::Finished {
                if let Some(launcher) = closer.get_webview_window(LAUNCHER_LABEL) {
                    let _ = launcher.close();
                }
            }
        })
        .build()?;
    harden_platform(&game);
    overlay.cover(app, &game);
    Ok(())
}

/// A typed address: these two strings, and whether it came with a certificate fingerprint.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    uri: String,
    db: String,
    /// Whether the entry has a `fingerprint` member, whatever its value: `null` and a malformed
    /// one count, so no spelling of a pinned address is opened as an unpinned one.
    #[serde(default, rename = "fingerprint", deserialize_with = "member_present")]
    pinned: bool,
}

/// `true` for a member that is there, read past whatever it holds.
fn member_present<'de, D: serde::Deserializer<'de>>(value: D) -> Result<bool, D::Error> {
    serde::de::IgnoredAny::deserialize(value).map(|_| true)
}

#[derive(Serialize)]
struct OpenWorldResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

fn refused(reason: &'static str) -> OpenWorldResult {
    OpenWorldResult {
        ok: false,
        reason: Some(reason),
    }
}

/// `openWorld`: takes the world's origin for its policy and opens a document `private_document`
/// wrote. A refusal opens nothing and answers with its reason. Not `async`: calls are answered
/// in the order they arrive, so of two in one turn the first claims the world.
#[tauri::command]
fn open_world(
    app: AppHandle,
    shell: State<'_, Shell>,
    webview: Webview,
    entry: Entry,
) -> OpenWorldResult {
    if !from_window(&webview, LAUNCHER_LABEL, LAUNCHER_SCHEME) {
        return refused("refused");
    }
    let mut policy = lock(&shell.policy);
    if policy.is_some() || app.get_webview_window(GAME_LABEL).is_some() {
        return refused("a world is already open");
    }
    let world = match world_for(&entry.uri, &entry.db, entry.pinned) {
        Ok(world) => world,
        Err(reason) => return refused(reason),
    };
    *policy = Some(world.policy.clone());
    drop(policy);
    // Built from a task: a window built inside a command that is not `async` deadlocks on
    // Windows.
    tauri::async_runtime::spawn(async move {
        if let Err(error) = open_game(&app, &world) {
            eprintln!("the game window did not open: {error}");
            *lock(&app.state::<Shell>().policy) = None;
        }
    });
    OpenWorldResult {
        ok: true,
        reason: None,
    }
}

/// `openExternal`: hands `url` to the system browser when `external_open_allowed` says so.
#[tauri::command]
fn open_external(shell: State<'_, Shell>, webview: Webview, url: String) -> bool {
    if !from_window(&webview, GAME_LABEL, GAME_SCHEME) {
        return false;
    }
    let recent = &shell.opened_external;
    // Inside the gap the rule is asked about a hand-over zero milliseconds ago; past it, none.
    if !external_open_allowed(&url, recent.since_ms()) || !recent.start(OPEN_EXTERNAL_GAP_MS) {
        return false;
    }
    // The browser's own failure is not the page's to learn.
    let _ = open::that_detached(&url);
    true
}

/// `open_overlay`: the game page reported Shift+Tab. Steam is asked for its overlay when
/// `overlay_open_allowed` says so; `false`: ignored. Not a member of the bridge the client reads.
#[tauri::command]
fn open_overlay(shell: State<'_, Shell>, webview: Webview) -> bool {
    from_window(&webview, GAME_LABEL, GAME_SCHEME) && shell.overlay.open()
}

/// A file the page asks to save. A member this does not name is ignored.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedFile {
    name: String,
    mime_type: String,
    text: String,
}

/// Clears the saving flag when a save ends, however it ends.
struct Saving<'a>(&'a AtomicBool);

impl Drop for Saving<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// `saveFile`: writes the file's text only to the path the player picks in a dialog that
/// suggests its name, after `saved_file_refusal` accepts the name, type and size. One save at a
/// time. The text is never logged.
#[tauri::command]
async fn save_file(
    app: AppHandle,
    shell: State<'_, Shell>,
    webview: Webview,
    file: SavedFile,
) -> Result<&'static str, ()> {
    let bytes = u64::try_from(file.text.len()).unwrap_or(u64::MAX);
    if !from_window(&webview, GAME_LABEL, GAME_SCHEME)
        || saved_file_refusal(&file.name, &file.mime_type, bytes).is_some()
        || shell.saving.swap(true, Ordering::SeqCst)
    {
        return Ok("refused");
    }
    let _saving = Saving(&shell.saving);
    let (picked, pick) = mpsc::channel();
    let name = file.name;
    let parent = app.get_webview_window(GAME_LABEL);
    // The system's dialog runs on the main thread.
    let asked = app.run_on_main_thread(move || {
        let mut dialog = rfd::FileDialog::new()
            .set_file_name(&name)
            .add_filter("JSON", &["json"]);
        if let Some(parent) = &parent {
            dialog = dialog.set_parent(parent);
        }
        let _ = picked.send(dialog.save_file());
    });
    if asked.is_err() {
        return Ok("failed");
    }
    let text = file.text;
    // The wait for the player and the write block a thread: not one of the async workers.
    let saved = tauri::async_runtime::spawn_blocking(move || match pick.recv() {
        Err(_) => "failed",
        Ok(None) => "cancelled",
        Ok(Some(path)) => match fs::write(path, text.as_bytes()) {
            Ok(()) => "saved",
            Err(_) => "failed",
        },
    });
    Ok(saved.await.unwrap_or("failed"))
}

/// Why the app has no data directory of its own.
enum Unclaimed {
    /// Another instance holds the directory's lock.
    Held,
    /// The directory or its lock file cannot be made or opened.
    Unusable(String),
}

/// The data directory, and the lock that makes this the one instance on it.
fn claim_data_dir(app: &AppHandle) -> Result<(PathBuf, File), Unclaimed> {
    let unusable = |error: &dyn std::fmt::Display| Unclaimed::Unusable(error.to_string());
    let dir = match user_data_dir(std::env::args_os()) {
        Some(dir) => dir,
        None => app.path().app_local_data_dir().map_err(|e| unusable(&e))?,
    };
    fs::create_dir_all(&dir).map_err(|e| unusable(&e))?;
    let instance = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("instance.lock"))
        .map_err(|e| unusable(&e))?;
    match instance.try_lock() {
        Ok(()) => Ok((dir, instance)),
        Err(TryLockError::WouldBlock) => Err(Unclaimed::Held),
        Err(TryLockError::Error(error)) => Err(unusable(&error)),
    }
}

fn main() {
    // Steam before any window: its overlay is drawn in the process that initialised it.
    let overlay = Overlay::start();
    let app = tauri::Builder::default()
        .register_uri_scheme_protocol(LAUNCHER_SCHEME, |_, request| {
            respond(
                &request,
                LAUNCHER_SCHEME,
                LAUNCHER_NAMES,
                LAUNCHER_BYTES,
                Some(launcher_policy()),
            )
        })
        .register_uri_scheme_protocol(GAME_SCHEME, |context, request| {
            let policy = context
                .app_handle()
                .try_state::<Shell>()
                .and_then(|shell| lock(&shell.policy).clone());
            respond(
                &request,
                GAME_SCHEME,
                GAME_NAMES,
                GAME_BYTES,
                policy.as_deref(),
            )
        })
        .invoke_handler(tauri::generate_handler![
            open_world,
            open_external,
            save_file,
            open_overlay
        ])
        .setup(move |app| {
            let (data_dir, instance) = match claim_data_dir(app.handle()) {
                Ok(claimed) => claimed,
                // A second start would share the first one's storage: it ends here.
                Err(Unclaimed::Held) => std::process::exit(0),
                Err(Unclaimed::Unusable(error)) => {
                    eprintln!("the data directory cannot be used: {error}");
                    std::process::exit(1);
                }
            };
            app.manage(Shell {
                data_dir,
                policy: Mutex::new(None),
                opened_external: Gap::default(),
                overlay,
                saving: AtomicBool::new(false),
                handing_over: AtomicBool::new(false),
                quitting: AtomicBool::new(false),
                _instance: instance,
            });
            open_launcher(app.handle())?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the app could not start");

    app.run(|app, event| match event {
        // The game window closed: the world is over and the launcher takes its place.
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } if label == GAME_LABEL => {
            let shell = app.state::<Shell>();
            *lock(&shell.policy) = None;
            shell.overlay.uncover();
            if shell.quitting.load(Ordering::SeqCst) {
                return;
            }
            shell.handing_over.store(true, Ordering::SeqCst);
            let handle = app.clone();
            let asked = app.run_on_main_thread(move || {
                let opened = open_launcher(&handle);
                handle
                    .state::<Shell>()
                    .handing_over
                    .store(false, Ordering::SeqCst);
                // With no window to close, nothing else would end the process.
                if opened.is_err() {
                    handle.exit(1);
                }
            });
            if asked.is_err() {
                app.exit(1);
            }
        }
        RunEvent::WindowEvent {
            label,
            event:
                WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. },
            ..
        } if label == GAME_LABEL => app.state::<Shell>().overlay.follow(),
        // No window is left: that ends the app unless the launcher is on its way. An exit the
        // app asked for by code is never held back.
        RunEvent::ExitRequested { code, api, .. } => {
            let shell = app.state::<Shell>();
            if code.is_none() && shell.handing_over.load(Ordering::SeqCst) {
                api.prevent_exit();
            } else {
                shell.quitting.store(true, Ordering::SeqCst);
            }
        }
        _ => {}
    });
}
