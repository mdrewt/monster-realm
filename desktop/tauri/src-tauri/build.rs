// Declares the app's commands to Tauri's access control, and embeds the two page bundles (the
// client's production build and the launcher page) as tables of name and bytes.

use std::{
    env,
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
    process::Command,
};

include!("src/commands.rs");

/// Every plain file under `dir`, as `/`-separated names relative to `base`, in name order. A link
/// is not followed out of the bundle.
fn walk(dir: &Path, base: &Path, names: &mut Vec<String>) {
    let mut entries: Vec<fs::DirEntry> = fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("the bundle directory {} cannot be read: {e}", dir.display()))
        .map(|entry| entry.expect("a directory entry"))
        .collect();
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        let kind = entry.file_type().expect("a file type");
        let path = entry.path();
        if kind.is_dir() {
            walk(&path, base, names);
        } else if kind.is_file() {
            let parts: Vec<&str> = path
                .strip_prefix(base)
                .expect("a path under the bundle")
                .components()
                .map(|part| part.as_os_str().to_str().expect("a UTF-8 file name"))
                .collect();
            names.push(parts.join("/"));
        }
    }
}

/// Write `<table>_NAMES` and `<table>_BYTES` for the bundle at `dir`. A bundle the schemes could
/// not serve whole (`shell_core::bundle_file_refusal`) stops the build, not a request.
fn embed(code: &mut String, table: &str, dir: &Path) {
    println!("cargo:rerun-if-changed={}", dir.display());
    let dir = dir.canonicalize().unwrap_or_else(|e| {
        panic!(
            "the bundle directory {} is missing ({e}): run `just desktop-build` first",
            dir.display()
        )
    });
    let mut names = Vec::new();
    walk(&dir, &dir, &mut names);
    assert!(
        names.iter().any(|name| name == "index.html"),
        "the bundle {} holds no index.html",
        dir.display()
    );
    for name in &names {
        if let Some(refusal) = shell_core::bundle_file_refusal(name) {
            panic!(
                "bundle file {name:?} in {}: {}",
                dir.display(),
                refusal.reason()
            );
        }
    }
    writeln!(code, "pub static {table}_NAMES: &[&str] = &{names:?};").unwrap();
    writeln!(code, "pub static {table}_BYTES: &[&[u8]] = &[").unwrap();
    for name in &names {
        writeln!(code, "    include_bytes!({:?}),", dir.join(name)).unwrap();
    }
    writeln!(code, "];").unwrap();
}

/// Windows: put Steam's library at `gen/steam/steam_api64.dll`, which `tauri.windows.conf.json`
/// names as a resource: Tauri's build step copies it beside the executable, which does not start
/// without it, and the installer carries it there. It comes out of the `steamworks-sys` package
/// the lock file names, found through `cargo metadata`.
fn stage_steam_library(manifest: &Path, target: &str) {
    println!("cargo:rerun-if-changed=Cargo.lock");
    let cargo = env::var("CARGO").expect("cargo names itself");
    let listed = Command::new(cargo)
        .args(["metadata", "--format-version", "1", "--locked"])
        .args(["--filter-platform", target])
        .current_dir(manifest)
        .output()
        .expect("cargo metadata runs");
    assert!(
        listed.status.success(),
        "cargo metadata failed: {}",
        String::from_utf8_lossy(&listed.stderr)
    );
    let metadata: serde_json::Value =
        serde_json::from_slice(&listed.stdout).expect("cargo metadata writes JSON");
    let package = metadata["packages"]
        .as_array()
        .and_then(|packages| {
            packages
                .iter()
                .find(|package| package["name"] == "steamworks-sys")
        })
        .and_then(|package| package["manifest_path"].as_str())
        .expect("the lock file names steamworks-sys");
    let library = Path::new(package)
        .parent()
        .expect("a manifest is in a directory")
        .join("lib/steam/redistributable_bin/win64/steam_api64.dll");
    let bytes = fs::read(&library)
        .unwrap_or_else(|e| panic!("Steam's library {} cannot be read: {e}", library.display()));
    let staged = manifest.join("gen/steam/steam_api64.dll");
    // Written only when it differs: Tauri's build step watches its resources.
    if fs::read(&staged).ok().as_deref() != Some(bytes.as_slice()) {
        fs::create_dir_all(staged.parent().expect("a file is in a directory"))
            .expect("the staging directory is made");
        fs::write(&staged, bytes).expect("Steam's library is staged");
    }
}

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("cargo sets the crate dir"));
    let target = env::var("TARGET").expect("cargo sets the target");
    if target.contains("windows") {
        stage_steam_library(&manifest, &target);
    }
    let mut code = String::new();
    embed(&mut code, "GAME", &manifest.join("../../../client/dist"));
    embed(&mut code, "LAUNCHER", &manifest.join("../../launcher/dist"));
    let out = PathBuf::from(env::var("OUT_DIR").expect("cargo sets the output dir"));
    fs::write(out.join("bundles.rs"), code).expect("the bundle tables are written");

    // With an app manifest, a command is callable only where a capability grants it.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("the Tauri build step runs");
}
