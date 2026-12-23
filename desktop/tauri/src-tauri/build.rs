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

/// Where Steam's SDK is: the directory `STEAM_SDK_LOCATION` names, which is also where the
/// `steamworks-sys` package then takes the library it links from, else that package's own copy.
/// The package is the one the lock file names, from a registry, found through `cargo metadata`.
fn steam_sdk(manifest: &Path, target: &str) -> PathBuf {
    println!("cargo:rerun-if-env-changed=STEAM_SDK_LOCATION");
    if let Ok(location) = env::var("STEAM_SDK_LOCATION") {
        let location = PathBuf::from(location);
        // A relative path would name one directory here and another in that package's build.
        assert!(
            location.is_absolute(),
            "STEAM_SDK_LOCATION is not an absolute path: {}",
            location.display()
        );
        return location;
    }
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
    let packages: Vec<&serde_json::Value> = metadata["packages"]
        .as_array()
        .map(|packages| {
            packages
                .iter()
                .filter(|package| package["name"] == "steamworks-sys")
                .collect()
        })
        .unwrap_or_default();
    let [package] = packages.as_slice() else {
        panic!(
            "the lock file names {} steamworks-sys packages, not one",
            packages.len()
        );
    };
    let from_registry = package["source"]
        .as_str()
        .is_some_and(|source| source.starts_with("registry+"));
    assert!(
        from_registry,
        "steamworks-sys does not come from a registry: {}",
        package["source"]
    );
    let manifest_path = package["manifest_path"]
        .as_str()
        .expect("a package has a manifest");
    Path::new(manifest_path)
        .parent()
        .expect("a manifest is in a directory")
        .join("lib/steam")
}

/// Windows: put Steam's library at `gen/steam/steam_api64.dll`, which `tauri.windows.conf.json`
/// names as a resource: Tauri's build step copies it beside the executable, which does not start
/// without it, and the installer carries it there.
fn stage_steam_library(manifest: &Path, target: &str) {
    println!("cargo:rerun-if-changed=Cargo.lock");
    let library = steam_sdk(manifest, target).join("redistributable_bin/win64/steam_api64.dll");
    println!("cargo:rerun-if-changed={}", library.display());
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
    // A file that names no app id would build an app that never finds Steam.
    println!("cargo:rerun-if-changed=steam_appid.txt");
    let app_id = fs::read_to_string(manifest.join("steam_appid.txt")).unwrap_or_default();
    assert!(
        shell_core::steam_app_id(&app_id).is_some(),
        "steam_appid.txt holds no Steam app id: {app_id:?}"
    );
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
